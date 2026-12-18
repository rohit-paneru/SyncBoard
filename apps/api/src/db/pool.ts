import { Pool, PoolClient } from "pg";
import { getEnv } from "../config/env.js";

let pool: Pool | null = null;

export function getPool(): Pool {
  if (!pool) {
    const env = getEnv();
    pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: 20,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return pool;
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs a database transaction scoped to a specific tenant (`workspaceId`).
 * Sets `app.current_workspace_id` locally on the transaction connection so
 * PostgreSQL Row-Level Security (RLS) acts as defense-in-depth alongside explicit WHERE clauses.
 */
export async function withTenantTransaction<T>(
  workspaceId: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const env = getEnv();
  return withTransaction(async (client) => {
    if (env.ENABLE_PG_RLS) {
      await client.query("SELECT set_config('app.current_workspace_id', $1, true)", [
        workspaceId,
      ]);
    }
    return fn(client);
  });
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
