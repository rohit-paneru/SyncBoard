import { Queue } from "bullmq";
import { createBullMQConnection } from "../redis/client.js";

export interface NotificationJobData {
  workspaceId: string;
  recipientUserId: string;
  recipientEmail?: string;
  type: "TASK_ASSIGNED" | "WORKSPACE_INVITE" | "BILLING_UPGRADED";
  title: string;
  payload: Record<string, unknown>;
}

export interface RebalanceColumnJobData {
  workspaceId: string;
  projectId: string;
  status: string;
}

let notificationQueue: Queue<NotificationJobData> | null = null;
let rebalanceQueue: Queue<RebalanceColumnJobData> | null = null;

export function getNotificationQueue(): Queue<NotificationJobData> {
  if (!notificationQueue) {
    notificationQueue = new Queue<NotificationJobData>("notifications", {
      connection: createBullMQConnection(),
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: "full-jitter",
        },
        removeOnComplete: 500,
        removeOnFail: 1000, // Preserved for Dead Letter Queue inspection
      },
    });
  }
  return notificationQueue;
}

export function getRebalanceQueue(): Queue<RebalanceColumnJobData> {
  if (!rebalanceQueue) {
    rebalanceQueue = new Queue<RebalanceColumnJobData>("column-rebalance", {
      connection: createBullMQConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
  }
  return rebalanceQueue;
}

export async function closeQueues(): Promise<void> {
  await Promise.all([
    notificationQueue?.close(),
    rebalanceQueue?.close(),
  ]);
  notificationQueue = null;
  rebalanceQueue = null;
}
