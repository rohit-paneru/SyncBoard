import { getEnv } from "./config/env.js";
import { closePool } from "./db/pool.js";
import { closeRedisClient } from "./redis/client.js";
import { closeRealtimeServer, initRealtimeServer } from "./realtime/socket.js";
import { closeQueues } from "./workers/queue.js";
import { buildServer } from "./server.js";

async function main(): Promise<void> {
  const env = getEnv();
  const app = await buildServer();

  await initRealtimeServer(app.server);

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(`SyncBoard API listening on http://${env.HOST}:${env.PORT}`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "Graceful shutdown initiated");

    try {
      await app.close();
      await closeRealtimeServer();
      await closeQueues();
      await closeRedisClient();
      await closePool();
      app.log.info("All connections drained cleanly");
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, "Error during graceful shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("Failed to start SyncBoard API:", err);
  process.exit(1);
});
