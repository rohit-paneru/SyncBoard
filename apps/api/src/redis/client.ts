import { Redis } from "ioredis";
import { getEnv } from "../config/env.js";

let mainClient: Redis | null = null;

export function getRedisClient(): Redis {
  if (!mainClient) {
    const env = getEnv();
    mainClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      lazyConnect: false,
    });
  }
  return mainClient;
}

export function createBullMQConnection(): Redis {
  const env = getEnv();
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
}

export function createPubSubClients(): { pubClient: Redis; subClient: Redis } {
  const env = getEnv();
  const pubClient = new Redis(env.REDIS_URL);
  const subClient = pubClient.duplicate();
  return { pubClient, subClient };
}

export async function closeRedisClient(): Promise<void> {
  if (mainClient) {
    await mainClient.quit();
    mainClient = null;
  }
}
