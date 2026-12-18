import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import { getEnv } from "./config/env.js";
import { createRateLimiterHook } from "./redis/rate-limiter.js";
import { httpRequestDuration } from "./metrics/prometheus.js";
import { authRoutes } from "./routes/auth.routes.js";
import { workspaceRoutes } from "./routes/workspace.routes.js";
import { projectRoutes } from "./routes/project.routes.js";
import { taskRoutes } from "./routes/task.routes.js";
import { webhookRoutes } from "./routes/webhook.routes.js";
import { metricsRoutes } from "./routes/metrics.routes.js";

export async function buildServer(): Promise<FastifyInstance> {
  const env = getEnv();

  const app = Fastify({
    logger: {
      level: env.NODE_ENV === "production" ? "info" : "debug",
    },
    requestIdHeader: "x-request-id",
    genReqId: () => crypto.randomUUID(),
  });

  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(","),
    credentials: true,
  });

  await app.register(cookie);

  // Prometheus HTTP latency tracking
  app.addHook("onRequest", async (request) => {
    (request as typeof request & { _startNs?: bigint })._startNs =
      process.hrtime.bigint();
  });

  app.addHook("onResponse", async (request, reply) => {
    const startNs = (request as typeof request & { _startNs?: bigint })
      ._startNs;
    if (startNs) {
      const durationSec = Number(process.hrtime.bigint() - startNs) / 1e9;
      const route = request.routeOptions?.url || request.url;
      httpRequestDuration.observe(
        {
          method: request.method,
          route,
          status_code: String(reply.statusCode),
        },
        durationSec
      );
    }
  });

  // Global API rate limiter (60 req burst, 2 req/sec sustained per actor/IP)
  const apiRateLimit = createRateLimiterHook({
    keyPrefix: "api",
    capacity: 60,
    refillPerSecond: 2,
  });

  await app.register(metricsRoutes);
  await app.register(webhookRoutes, { prefix: "/api/webhooks" });
  await app.register(authRoutes, { prefix: "/api/auth" });

  await app.register(
    async (protectedScope) => {
      protectedScope.addHook("preHandler", apiRateLimit);
      await protectedScope.register(workspaceRoutes);
      await protectedScope.register(projectRoutes);
      await protectedScope.register(taskRoutes);
    },
    { prefix: "/api/workspaces" }
  );

  return app;
}
