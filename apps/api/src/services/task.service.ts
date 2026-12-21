import crypto from "node:crypto";
import {
  decodeCursor,
  encodeCursor,
  generateKeyBetween,
  needsRebalance,
  type TaskDTO,
  type TaskStatus,
} from "@syncboard/shared";
import { getEnv } from "../config/env.js";
import { withTenantTransaction } from "../db/pool.js";
import { getDemoStore } from "../demo/store.js";
import { getRedisClient } from "../redis/client.js";
import { emitWorkspaceEvent } from "../realtime/socket.js";
import { getNotificationQueue, getRebalanceQueue } from "../workers/queue.js";

interface TaskRow {
  id: string;
  workspace_id: string;
  project_id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: number;
  position: string;
  assignee_id: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

function mapTaskRow(row: TaskRow): TaskDTO {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    position: row.position,
    assigneeId: row.assignee_id,
    version: row.version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export class VersionConflictError extends Error {
  constructor(public readonly serverState: TaskDTO | null) {
    super("Optimistic concurrency conflict: task was modified by another user");
    this.name = "VersionConflictError";
  }
}

export async function listBoardTasks(
  workspaceId: string,
  projectId: string
): Promise<TaskDTO[]> {
  if (getEnv().DEMO_MODE) {
    const store = getDemoStore();
    return Array.from(store.tasks.values())
      .filter((t) => t.workspaceId === workspaceId && t.projectId === projectId)
      .sort((a, b) =>
        a.status !== b.status
          ? a.status.localeCompare(b.status)
          : a.position < b.position
          ? -1
          : a.position > b.position
          ? 1
          : 0
      );
  }

  const cacheKey = `board:${workspaceId}:${projectId}`;
  const redis = getRedisClient();

  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      return JSON.parse(cached) as TaskDTO[];
    }
  } catch {
    // Fallback to DB
  }

  const tasks = await withTenantTransaction(workspaceId, async (client) => {
    const res = await client.query<TaskRow>(
      `SELECT id, workspace_id, project_id, title, description, status, priority,
              position, assignee_id, version, created_at, updated_at
       FROM tasks
       WHERE workspace_id = $1 AND project_id = $2 AND deleted_at IS NULL
       ORDER BY status ASC, position COLLATE "C" ASC`,
      [workspaceId, projectId]
    );
    return res.rows.map(mapTaskRow);
  });

  try {
    await redis.set(cacheKey, JSON.stringify(tasks), "EX", 60);
  } catch {
    // Ignore cache failure
  }

  return tasks;
}

async function invalidateBoardCache(
  workspaceId: string,
  projectId: string
): Promise<void> {
  if (getEnv().DEMO_MODE) return;
  try {
    await getRedisClient().del(`board:${workspaceId}:${projectId}`);
  } catch {
    // Ignore
  }
}

export async function createTask(params: {
  workspaceId: string;
  projectId: string;
  actorId: string;
  title: string;
  description?: string;
  status: TaskStatus;
  priority: number;
  assigneeId?: string | null;
}): Promise<TaskDTO> {
  if (getEnv().DEMO_MODE) {
    const store = getDemoStore();
    const col = Array.from(store.tasks.values())
      .filter(
        (t) =>
          t.workspaceId === params.workspaceId &&
          t.projectId === params.projectId &&
          t.status === params.status
      )
      .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
    const lastPos = col[col.length - 1]?.position ?? null;
    const now = new Date().toISOString();
    const created: TaskDTO = {
      id: crypto.randomUUID(),
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      title: params.title,
      description: params.description ?? null,
      status: params.status,
      priority: params.priority,
      position: generateKeyBetween(lastPos, null),
      assigneeId: params.assigneeId ?? null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    store.tasks.set(created.id, created);
    store.auditLogs.push({
      id: crypto.randomUUID(),
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      action: "task.created",
      entityType: "task",
      entityId: created.id,
      metadata: { title: created.title, status: created.status },
      createdAt: now,
    });
    emitWorkspaceEvent(params.workspaceId, {
      type: "task:created",
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      task: created,
    });
    return created;
  }

  const task = await withTenantTransaction(params.workspaceId, async (client) => {
    // Append at end of target column using current max position
    const tailRes = await client.query<{ position: string }>(
      `SELECT position FROM tasks
       WHERE workspace_id = $1 AND project_id = $2 AND status = $3 AND deleted_at IS NULL
       ORDER BY position COLLATE "C" DESC
       LIMIT 1`,
      [params.workspaceId, params.projectId, params.status]
    );

    const lastPos = tailRes.rows[0]?.position ?? null;
    const newPos = generateKeyBetween(lastPos, null);

    const insertRes = await client.query<TaskRow>(
      `INSERT INTO tasks (
        workspace_id, project_id, title, description, status, priority, position, assignee_id, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING id, workspace_id, project_id, title, description, status, priority,
                position, assignee_id, version, created_at, updated_at`,
      [
        params.workspaceId,
        params.projectId,
        params.title,
        params.description ?? null,
        params.status,
        params.priority,
        newPos,
        params.assigneeId ?? null,
        params.actorId,
      ]
    );

    const created = mapTaskRow(insertRes.rows[0]);

    await client.query(
      `INSERT INTO audit_logs (workspace_id, actor_id, action, entity_type, entity_id, metadata)
       VALUES ($1, $2, 'task.created', 'task', $3, $4::jsonb)`,
      [
        params.workspaceId,
        params.actorId,
        created.id,
        JSON.stringify({ title: created.title, status: created.status }),
      ]
    );

    return created;
  });

  await invalidateBoardCache(params.workspaceId, params.projectId);
  emitWorkspaceEvent(params.workspaceId, {
    type: "task:created",
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    task,
  });

  if (task.assigneeId) {
    await enqueueAssignmentNotification(params.workspaceId, task);
  }

  return task;
}

/**
 * Moves a task across columns or reorders within a column in O(1) DB write
 * using Fractional Indexing + Optimistic Concurrency Control (version check).
 */
export async function moveTask(params: {
  workspaceId: string;
  taskId: string;
  actorId: string;
  status: TaskStatus;
  prevPosition: string | null;
  nextPosition: string | null;
  expectedVersion: number;
  clientMutationId?: string;
}): Promise<TaskDTO> {
  const newPosition = generateKeyBetween(
    params.prevPosition,
    params.nextPosition
  );

  if (getEnv().DEMO_MODE) {
    const store = getDemoStore();
    const existing = store.tasks.get(params.taskId);
    if (
      !existing ||
      existing.workspaceId !== params.workspaceId ||
      existing.version !== params.expectedVersion
    ) {
      throw new VersionConflictError(
        existing && existing.workspaceId === params.workspaceId ? existing : null
      );
    }
    const now = new Date().toISOString();
    const updated: TaskDTO = {
      ...existing,
      status: params.status,
      position: newPosition,
      version: existing.version + 1,
      updatedAt: now,
    };
    store.tasks.set(updated.id, updated);
    store.auditLogs.push({
      id: crypto.randomUUID(),
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      action: "task.moved",
      entityType: "task",
      entityId: updated.id,
      metadata: { status: updated.status, position: updated.position },
      createdAt: now,
    });
    emitWorkspaceEvent(params.workspaceId, {
      type: "task:moved",
      workspaceId: params.workspaceId,
      projectId: updated.projectId,
      task: updated,
      clientMutationId: params.clientMutationId,
    });
    return updated;
  }

  const updated = await withTenantTransaction(params.workspaceId, async (client) => {
    const res = await client.query<TaskRow>(
      `UPDATE tasks
       SET status = $1,
           position = $2,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $3
         AND workspace_id = $4
         AND version = $5
         AND deleted_at IS NULL
       RETURNING id, workspace_id, project_id, title, description, status, priority,
                 position, assignee_id, version, created_at, updated_at`,
      [
        params.status,
        newPosition,
        params.taskId,
        params.workspaceId,
        params.expectedVersion,
      ]
    );

    if (res.rowCount === 0) {
      const currentRes = await client.query<TaskRow>(
        `SELECT id, workspace_id, project_id, title, description, status, priority,
                position, assignee_id, version, created_at, updated_at
         FROM tasks
         WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [params.taskId, params.workspaceId]
      );
      const serverState = currentRes.rows[0]
        ? mapTaskRow(currentRes.rows[0])
        : null;
      throw new VersionConflictError(serverState);
    }

    const row = mapTaskRow(res.rows[0]);

    await client.query(
      `INSERT INTO audit_logs (workspace_id, actor_id, action, entity_type, entity_id, metadata)
       VALUES ($1, $2, 'task.moved', 'task', $3, $4::jsonb)`,
      [
        params.workspaceId,
        params.actorId,
        row.id,
        JSON.stringify({ status: row.status, position: row.position }),
      ]
    );

    return row;
  });

  await invalidateBoardCache(params.workspaceId, updated.projectId);

  emitWorkspaceEvent(params.workspaceId, {
    type: "task:moved",
    workspaceId: params.workspaceId,
    projectId: updated.projectId,
    task: updated,
    clientMutationId: params.clientMutationId,
  });

  // Trigger background rebalance if fractional key precision grows too deep
  if (needsRebalance(updated.position)) {
    try {
      await getRebalanceQueue().add(
        "rebalance",
        {
          workspaceId: params.workspaceId,
          projectId: updated.projectId,
          status: updated.status,
        },
        {
          jobId: `rebalance:${params.workspaceId}:${updated.projectId}:${updated.status}`,
        }
      );
    } catch {
      // Non-critical if queue temporarily unavailable
    }
  }

  return updated;
}

export async function updateTask(params: {
  workspaceId: string;
  taskId: string;
  actorId: string;
  title?: string;
  description?: string | null;
  priority?: number;
  assigneeId?: string | null;
  expectedVersion: number;
  clientMutationId?: string;
}): Promise<TaskDTO> {
  if (getEnv().DEMO_MODE) {
    const store = getDemoStore();
    const existing = store.tasks.get(params.taskId);
    if (
      !existing ||
      existing.workspaceId !== params.workspaceId ||
      existing.version !== params.expectedVersion
    ) {
      throw new VersionConflictError(
        existing && existing.workspaceId === params.workspaceId ? existing : null
      );
    }
    const now = new Date().toISOString();
    const updated: TaskDTO = {
      ...existing,
      title: params.title ?? existing.title,
      description:
        params.description !== undefined ? params.description : existing.description,
      priority: params.priority ?? existing.priority,
      assigneeId:
        params.assigneeId !== undefined ? params.assigneeId : existing.assigneeId,
      version: existing.version + 1,
      updatedAt: now,
    };
    store.tasks.set(updated.id, updated);
    store.auditLogs.push({
      id: crypto.randomUUID(),
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      action: "task.updated",
      entityType: "task",
      entityId: updated.id,
      metadata: { title: updated.title, priority: updated.priority },
      createdAt: now,
    });
    emitWorkspaceEvent(params.workspaceId, {
      type: "task:updated",
      workspaceId: params.workspaceId,
      projectId: updated.projectId,
      task: updated,
      clientMutationId: params.clientMutationId,
    });
    return updated;
  }

  const { updated, previousAssigneeId } = await withTenantTransaction(
    params.workspaceId,
    async (client) => {
      const existing = await client.query<{ assignee_id: string | null }>(
        `SELECT assignee_id FROM tasks WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
        [params.taskId, params.workspaceId]
      );

      const res = await client.query<TaskRow>(
        `UPDATE tasks
         SET title = COALESCE($1, title),
             description = CASE WHEN $2::boolean THEN $3 ELSE description END,
             priority = COALESCE($4, priority),
             assignee_id = CASE WHEN $5::boolean THEN $6 ELSE assignee_id END,
             version = version + 1,
             updated_at = NOW()
         WHERE id = $7
           AND workspace_id = $8
           AND version = $9
           AND deleted_at IS NULL
         RETURNING id, workspace_id, project_id, title, description, status, priority,
                   position, assignee_id, version, created_at, updated_at`,
        [
          params.title ?? null,
          params.description !== undefined,
          params.description ?? null,
          params.priority ?? null,
          params.assigneeId !== undefined,
          params.assigneeId ?? null,
          params.taskId,
          params.workspaceId,
          params.expectedVersion,
        ]
      );

      if (res.rowCount === 0) {
        const currentRes = await client.query<TaskRow>(
          `SELECT id, workspace_id, project_id, title, description, status, priority,
                  position, assignee_id, version, created_at, updated_at
           FROM tasks
           WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL`,
          [params.taskId, params.workspaceId]
        );
        throw new VersionConflictError(
          currentRes.rows[0] ? mapTaskRow(currentRes.rows[0]) : null
        );
      }

      const mapped = mapTaskRow(res.rows[0]);
      await client.query(
        `INSERT INTO audit_logs (workspace_id, actor_id, action, entity_type, entity_id, metadata)
         VALUES ($1, $2, 'task.updated', 'task', $3, $4::jsonb)`,
        [
          params.workspaceId,
          params.actorId,
          mapped.id,
          JSON.stringify({ title: mapped.title, priority: mapped.priority }),
        ]
      );

      return {
        updated: mapped,
        previousAssigneeId: existing.rows[0]?.assignee_id ?? null,
      };
    }
  );

  await invalidateBoardCache(params.workspaceId, updated.projectId);
  emitWorkspaceEvent(params.workspaceId, {
    type: "task:updated",
    workspaceId: params.workspaceId,
    projectId: updated.projectId,
    task: updated,
    clientMutationId: params.clientMutationId,
  });

  if (updated.assigneeId && updated.assigneeId !== previousAssigneeId) {
    await enqueueAssignmentNotification(params.workspaceId, updated);
  }

  return updated;
}

export async function listAuditFeed(params: {
  workspaceId: string;
  cursor?: string;
  limit?: number;
}) {
  const limit = Math.min(Math.max(params.limit ?? 20, 1), 50);
  const decoded = params.cursor ? decodeCursor(params.cursor) : null;

  if (getEnv().DEMO_MODE) {
    const store = getDemoStore();
    const sorted = store.auditLogs
      .filter((a) => a.workspaceId === params.workspaceId)
      .sort((a, b) =>
        a.createdAt !== b.createdAt
          ? b.createdAt.localeCompare(a.createdAt)
          : b.id.localeCompare(a.id)
      )
      .filter((a) => {
        if (!decoded) return true;
        if (a.createdAt < decoded.createdAt) return true;
        if (a.createdAt === decoded.createdAt && a.id < decoded.id) return true;
        return false;
      });

    const hasNextPage = sorted.length > limit;
    const items = sorted.slice(0, limit).map((r) => {
      const actor = r.actorId ? store.users.get(r.actorId) : null;
      return {
        id: r.id,
        action: r.action,
        entityType: r.entityType,
        entityId: r.entityId,
        metadata: r.metadata,
        actorName: actor?.fullName ?? null,
        actorEmail: actor?.email ?? null,
        createdAt: r.createdAt,
      };
    });
    const last = items[items.length - 1];
    return {
      items,
      nextCursor:
        hasNextPage && last
          ? encodeCursor({ createdAt: last.createdAt, id: last.id })
          : null,
      hasNextPage,
    };
  }

  return withTenantTransaction(params.workspaceId, async (client) => {
    const query = decoded
      ? `SELECT a.id, a.action, a.entity_type, a.entity_id, a.metadata, a.created_at,
                u.full_name AS actor_name, u.email AS actor_email
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.actor_id
         WHERE a.workspace_id = $1
           AND (a.created_at, a.id) < ($2::timestamptz, $3::uuid)
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT $4`
      : `SELECT a.id, a.action, a.entity_type, a.entity_id, a.metadata, a.created_at,
                u.full_name AS actor_name, u.email AS actor_email
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.actor_id
         WHERE a.workspace_id = $1
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT $2`;

    const values = decoded
      ? [params.workspaceId, decoded.createdAt, decoded.id, limit + 1]
      : [params.workspaceId, limit + 1];

    const res = await client.query<{
      id: string;
      action: string;
      entity_type: string;
      entity_id: string | null;
      metadata: Record<string, unknown>;
      created_at: Date;
      actor_name: string | null;
      actor_email: string | null;
    }>(query, values);

    const hasNextPage = res.rows.length > limit;
    const items = res.rows.slice(0, limit).map((r) => ({
      id: r.id,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      metadata: r.metadata,
      actorName: r.actor_name,
      actorEmail: r.actor_email,
      createdAt: r.created_at.toISOString(),
    }));

    const last = items[items.length - 1];
    const nextCursor =
      hasNextPage && last
        ? encodeCursor({ createdAt: last.createdAt, id: last.id })
        : null;

    return { items, nextCursor, hasNextPage };
  });
}

async function enqueueAssignmentNotification(
  workspaceId: string,
  task: TaskDTO
): Promise<void> {
  if (!task.assigneeId) return;
  try {
    await getNotificationQueue().add(
      "notify.task_assigned",
      {
        workspaceId,
        recipientUserId: task.assigneeId,
        type: "TASK_ASSIGNED",
        title: `You were assigned to "${task.title}"`,
        payload: {
          taskId: task.id,
          projectId: task.projectId,
          status: task.status,
        },
      },
      {
        jobId: `assign:${task.id}:${task.assigneeId}:v${task.version}`,
      }
    );
  } catch {
    // Do not fail HTTP write if notification queue is unavailable
  }
}
