import { Worker, type Job } from "bullmq";
import { generateNKeysBetween } from "@syncboard/shared";
import { getEnv } from "../config/env.js";
import { closePool, withTenantTransaction } from "../db/pool.js";
import { createBullMQConnection, getRedisClient, closeRedisClient } from "../redis/client.js";
import type {
  NotificationJobData,
  RebalanceColumnJobData,
} from "./queue.js";

/**
 * Exponential Backoff with Full Jitter:
 * sleep = random(0, min(capMs, baseMs * 2^attempt))
 * Prevents Thundering Herd when an external email provider recovers.
 */
export function computeFullJitterDelayMs(
  attemptsMade: number,
  baseMs: number = 1000,
  capMs: number = 60_000
): number {
  const exp = Math.min(capMs, baseMs * Math.pow(2, attemptsMade));
  return Math.floor(Math.random() * exp);
}

async function processNotification(
  job: Job<NotificationJobData>
): Promise<void> {
  const { workspaceId, recipientUserId, type, title, payload, recipientEmail } =
    job.data;

  // 1. Persist in-app notification durably inside tenant-scoped transaction
  await withTenantTransaction(workspaceId, async (client) => {
    await client.query(
      `INSERT INTO notifications (workspace_id, user_id, type, title, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [workspaceId, recipientUserId, type, title, JSON.stringify(payload)]
    );
  });

  // 2. Dispatch email if provider configured (non-blocking relative to HTTP request)
  const env = getEnv();
  if (env.RESEND_API_KEY && recipientEmail) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: env.SMTP_FROM,
        to: recipientEmail,
        subject: `[SyncBoard] ${title}`,
        html: `<p>${title}</p><pre>${JSON.stringify(payload, null, 2)}</pre>`,
      }),
    });
    if (!res.ok) {
      throw new Error(`Email delivery failed with HTTP ${res.status}`);
    }
  } else {
    console.log(
      JSON.stringify({
        level: "info",
        msg: "Notification processed (email simulated in dev)",
        jobId: job.id,
        workspaceId,
        recipientUserId,
        type,
        title,
      })
    );
  }
}

async function processColumnRebalance(
  job: Job<RebalanceColumnJobData>
): Promise<void> {
  const { workspaceId, projectId, status } = job.data;
  const lockKey = `lock:rebalance:${workspaceId}:${projectId}:${status}`;
  const redis = getRedisClient();

  const acquired = await redis.set(lockKey, "1", "EX", 30, "NX");
  if (!acquired) return;

  try {
    await withTenantTransaction(workspaceId, async (client) => {
      const res = await client.query<{ id: string }>(
        `SELECT id FROM tasks
         WHERE workspace_id = $1 AND project_id = $2 AND status = $3 AND deleted_at IS NULL
         ORDER BY position COLLATE "C" ASC`,
        [workspaceId, projectId, status]
      );

      if (res.rows.length === 0) return;

      const freshKeys = generateNKeysBetween(null, null, res.rows.length);
      for (let i = 0; i < res.rows.length; i++) {
        await client.query(
          `UPDATE tasks SET position = $1 WHERE id = $2 AND workspace_id = $3`,
          [freshKeys[i], res.rows[i].id, workspaceId]
        );
      }
    });
  } finally {
    await redis.del(lockKey);
  }
}

export function startWorkers() {
  const notificationWorker = new Worker<NotificationJobData>(
    "notifications",
    processNotification,
    {
      connection: createBullMQConnection(),
      concurrency: 10,
      settings: {
        backoffStrategy: (attemptsMade: number) =>
          computeFullJitterDelayMs(attemptsMade),
      },
    }
  );

  const rebalanceWorker = new Worker<RebalanceColumnJobData>(
    "column-rebalance",
    processColumnRebalance,
    {
      connection: createBullMQConnection(),
      concurrency: 2,
    }
  );

  notificationWorker.on("failed", (job, err) => {
    console.error(
      JSON.stringify({
        level: "error",
        msg: "Notification job failed",
        jobId: job?.id,
        attemptsMade: job?.attemptsMade,
        err: err.message,
      })
    );
  });

  return { notificationWorker, rebalanceWorker };
}

// Allow running as standalone worker process (`npm run dev:worker`)
const isDirectRun =
  process.argv[1]?.endsWith("worker.ts") ||
  process.argv[1]?.endsWith("worker.js");

if (isDirectRun) {
  const { notificationWorker, rebalanceWorker } = startWorkers();
  console.log("SyncBoard BullMQ workers started.");

  const shutdown = async () => {
    console.log("Shutting down workers gracefully...");
    await Promise.all([notificationWorker.close(), rebalanceWorker.close()]);
    await closeRedisClient();
    await closePool();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
