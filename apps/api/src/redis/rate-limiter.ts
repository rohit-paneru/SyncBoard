import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { getEnv } from "../config/env.js";
import { getDemoStore } from "../demo/store.js";
import { getRedisClient } from "./client.js";

/**
 * Atomic Token Bucket Rate Limiter executed inside Redis Lua.
 * Single-threaded Redis execution eliminates GET+INCR race conditions.
 */
export const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local requested = tonumber(ARGV[4])

local data = redis.call("HMGET", key, "tokens", "last_refill")
local tokens = tonumber(data[1])
local last_refill = tonumber(data[2])

if tokens == nil then
  tokens = capacity
  last_refill = now
else
  local elapsed = math.max(0, now - last_refill)
  tokens = math.min(capacity, tokens + (elapsed * rate))
  last_refill = now
end

local allowed = 0
local retry_after_ms = 0

if tokens >= requested then
  tokens = tokens - requested
  allowed = 1
else
  retry_after_ms = math.ceil((requested - tokens) / rate)
end

redis.call("HMSET", key, "tokens", tokens, "last_refill", last_refill)
local ttl_sec = math.ceil(capacity / (rate * 1000)) + 1
redis.call("EXPIRE", key, ttl_sec)

return { allowed, math.floor(tokens), retry_after_ms }
`;

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export async function consumeTokenBucket(
  redis: Redis,
  key: string,
  capacity: number,
  refillPerSecond: number,
  requestedTokens: number = 1
): Promise<RateLimitResult> {
  const ratePerMs = refillPerSecond / 1000;
  const now = Date.now();
  const raw = (await redis.eval(
    TOKEN_BUCKET_LUA,
    1,
    key,
    String(capacity),
    String(ratePerMs),
    String(now),
    String(requestedTokens)
  )) as [number, number, number];

  return {
    allowed: raw[0] === 1,
    remaining: Math.max(0, Number(raw[1])),
    retryAfterMs: Number(raw[2]),
  };
}

export interface RateLimitOptions {
  capacity: number;
  refillPerSecond: number;
  keyPrefix: string;
  failClosed?: boolean;
}

export function createRateLimiterHook(opts: RateLimitOptions) {
  return async function rateLimitHook(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const actor =
      (request as FastifyRequest & { userId?: string }).userId ?? request.ip;
    const key = `rl:${opts.keyPrefix}:${actor}`;

    try {
      const res = getEnv().DEMO_MODE
        ? getDemoStore().consumeTokenBucket(key, opts.capacity, opts.refillPerSecond)
        : await consumeTokenBucket(
            getRedisClient(),
            key,
            opts.capacity,
            opts.refillPerSecond
          );

      reply.header("X-RateLimit-Limit", String(opts.capacity));
      reply.header("X-RateLimit-Remaining", String(res.remaining));

      if (!res.allowed) {
        const retrySec = Math.max(1, Math.ceil(res.retryAfterMs / 1000));
        reply.header("Retry-After", String(retrySec));
        reply.code(429).send({
          error: "Too Many Requests",
          code: "RATE_LIMIT_EXCEEDED",
          retryAfterSeconds: retrySec,
        });
        return;
      }
    } catch (err) {
      request.log.warn({ err }, "Rate limiter Redis error");
      if (opts.failClosed) {
        reply.code(503).send({
          error: "Service temporarily unavailable",
          code: "RATE_LIMITER_UNAVAILABLE",
        });
      }
      // Fail-open on non-critical paths so a cache hiccup doesn't cause an outage.
    }
  };
}
