import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { getEnv } from "../config/env.js";
import { getRedisClient } from "../redis/client.js";

export interface AccessTokenClaims {
  sub: string; // userId
  email: string;
}

interface StoredRefreshMetadata {
  userId: string;
  email: string;
  familyId: string;
  used: boolean;
}

export function hashRefreshToken(rawToken: string): string {
  const env = getEnv();
  return crypto
    .createHmac("sha256", env.JWT_REFRESH_PEPPER)
    .update(rawToken)
    .digest("hex");
}

export function signAccessToken(claims: AccessTokenClaims): string {
  const env = getEnv();
  return jwt.sign(claims, env.JWT_ACCESS_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
  });
}

export function verifyAccessToken(token: string): AccessTokenClaims {
  const env = getEnv();
  const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET) as jwt.JwtPayload;
  if (typeof decoded.sub !== "string" || typeof decoded.email !== "string") {
    throw new Error("Invalid access token claims");
  }
  return { sub: decoded.sub, email: decoded.email };
}

/**
 * Issues a new refresh token inside a token family and persists only its HMAC-SHA256 hash in Redis.
 */
export async function issueRefreshToken(
  userId: string,
  email: string,
  familyId: string = crypto.randomUUID()
): Promise<{ rawToken: string; familyId: string }> {
  const env = getEnv();
  const redis = getRedisClient();
  const rawToken = crypto.randomBytes(48).toString("base64url");
  const tokenHash = hashRefreshToken(rawToken);

  const meta: StoredRefreshMetadata = {
    userId,
    email,
    familyId,
    used: false,
  };

  const ttl = env.REFRESH_TOKEN_TTL_SECONDS;
  await redis
    .multi()
    .set(`rt:${tokenHash}`, JSON.stringify(meta), "EX", ttl)
    .sadd(`rt_family:${familyId}`, tokenHash)
    .expire(`rt_family:${familyId}`, ttl)
    .exec();

  return { rawToken, familyId };
}

/**
 * Rotates a refresh token.
 * If an already-used refresh token is presented (replay / theft detected),
 * the ENTIRE token family is revoked immediately.
 */
export async function rotateRefreshToken(rawToken: string): Promise<{
  accessToken: string;
  refreshToken: string;
  userId: string;
  email: string;
}> {
  const redis = getRedisClient();
  const tokenHash = hashRefreshToken(rawToken);
  const key = `rt:${tokenHash}`;
  const rawMeta = await redis.get(key);

  if (!rawMeta) {
    throw new Error("INVALID_REFRESH_TOKEN");
  }

  const meta = JSON.parse(rawMeta) as StoredRefreshMetadata;

  if (meta.used) {
    // Reuse detection: revoke every token in this session family.
    const familyKey = `rt_family:${meta.familyId}`;
    const hashes = await redis.smembers(familyKey);
    const pipeline = redis.multi();
    for (const h of hashes) {
      pipeline.del(`rt:${h}`);
    }
    pipeline.del(familyKey);
    await pipeline.exec();
    throw new Error("REFRESH_TOKEN_REUSE_DETECTED");
  }

  // Mark old token as used (keep short TTL window to catch replay attempts).
  meta.used = true;
  const remainingTtl = await redis.ttl(key);
  await redis.set(
    key,
    JSON.stringify(meta),
    "EX",
    Math.max(remainingTtl, 300)
  );

  const next = await issueRefreshToken(meta.userId, meta.email, meta.familyId);
  const accessToken = signAccessToken({ sub: meta.userId, email: meta.email });

  return {
    accessToken,
    refreshToken: next.rawToken,
    userId: meta.userId,
    email: meta.email,
  };
}

export async function revokeRefreshToken(rawToken: string): Promise<void> {
  const redis = getRedisClient();
  const tokenHash = hashRefreshToken(rawToken);
  const rawMeta = await redis.get(`rt:${tokenHash}`);
  if (!rawMeta) return;
  const meta = JSON.parse(rawMeta) as StoredRefreshMetadata;
  const familyKey = `rt_family:${meta.familyId}`;
  const hashes = await redis.smembers(familyKey);
  const pipeline = redis.multi();
  for (const h of hashes) {
    pipeline.del(`rt:${h}`);
  }
  pipeline.del(familyKey);
  await pipeline.exec();
}
