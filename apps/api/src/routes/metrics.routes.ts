import type { FastifyInstance } from "fastify";
import { getEnv } from "../config/env.js";
import { getPool } from "../db/pool.js";
import { getRedisClient } from "../redis/client.js";
import { register } from "../metrics/prometheus.js";

export async function metricsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async (_request, reply) => {
    if (getEnv().DEMO_MODE) {
      return {
        status: "ok",
        mode: "demo-in-memory",
        checks: { store: "ok", realtime: "ok" },
        uptimeSeconds: Math.floor(process.uptime()),
      };
    }

    const checks: Record<string, string> = { postgres: "down", redis: "down" };
    try {
      await getPool().query("SELECT 1");
      checks.postgres = "ok";
    } catch {
      checks.postgres = "error";
    }

    try {
      const pong = await getRedisClient().ping();
      checks.redis = pong === "PONG" ? "ok" : "error";
    } catch {
      checks.redis = "error";
    }

    const healthy = checks.postgres === "ok" && checks.redis === "ok";
    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? "ok" : "degraded",
      checks,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  app.get("/metrics", async (_request, reply) => {
    reply.header("Content-Type", register.contentType);
    return register.metrics();
  });
}
