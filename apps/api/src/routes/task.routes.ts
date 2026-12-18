import type { FastifyInstance } from "fastify";
import {
  CreateTaskSchema,
  MoveTaskSchema,
  UpdateTaskSchema,
} from "@syncboard/shared";
import {
  requireWorkspacePermission,
  type AuthenticatedRequest,
} from "../middleware/auth.js";
import {
  VersionConflictError,
  createTask,
  listAuditFeed,
  listBoardTasks,
  moveTask,
  updateTask,
} from "../services/task.service.js";
import { occConflictCounter } from "../metrics/prometheus.js";

export async function taskRoutes(app: FastifyInstance): Promise<void> {
  // Load Kanban board tasks (cached in Redis + sorted by position COLLATE "C")
  app.get(
    "/:workspaceId/projects/:projectId/tasks",
    { preHandler: [requireWorkspacePermission("tasks:read")] },
    async (request) => {
      const req = request as AuthenticatedRequest;
      const { projectId } = request.params as { projectId: string };
      const tasks = await listBoardTasks(req.workspaceId!, projectId);
      return { tasks };
    }
  );

  // Create task
  app.post(
    "/:workspaceId/tasks",
    { preHandler: [requireWorkspacePermission("tasks:write")] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const parsed = CreateTaskSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      const task = await createTask({
        workspaceId: req.workspaceId!,
        actorId: req.userId,
        ...parsed.data,
      });

      return reply.code(201).send({ task });
    }
  );

  // Drag-and-drop move / reorder (O(1) Fractional Indexing + OCC version check)
  app.patch(
    "/:workspaceId/tasks/:taskId/move",
    { preHandler: [requireWorkspacePermission("tasks:write")] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const { taskId } = request.params as { taskId: string };
      const parsed = MoveTaskSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      try {
        const task = await moveTask({
          workspaceId: req.workspaceId!,
          taskId,
          actorId: req.userId,
          ...parsed.data,
        });
        return { task };
      } catch (err) {
        if (err instanceof VersionConflictError) {
          occConflictCounter.inc();
          return reply.code(409).send({
            error: err.message,
            code: "VERSION_CONFLICT",
            serverState: err.serverState,
          });
        }
        throw err;
      }
    }
  );

  // Update task details (OCC version check)
  app.patch(
    "/:workspaceId/tasks/:taskId",
    { preHandler: [requireWorkspacePermission("tasks:write")] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const { taskId } = request.params as { taskId: string };
      const parsed = UpdateTaskSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      try {
        const task = await updateTask({
          workspaceId: req.workspaceId!,
          taskId,
          actorId: req.userId,
          ...parsed.data,
        });
        return { task };
      } catch (err) {
        if (err instanceof VersionConflictError) {
          occConflictCounter.inc();
          return reply.code(409).send({
            error: err.message,
            code: "VERSION_CONFLICT",
            serverState: err.serverState,
          });
        }
        throw err;
      }
    }
  );

  // Keyset (Cursor-Based) Audit Log Feed
  app.get(
    "/:workspaceId/activity",
    { preHandler: [requireWorkspacePermission("tasks:read")] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const { cursor, limit } = request.query as {
        cursor?: string;
        limit?: string;
      };

      try {
        return await listAuditFeed({
          workspaceId: req.workspaceId!,
          cursor,
          limit: limit ? Number(limit) : undefined,
        });
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : "Invalid cursor",
        });
      }
    }
  );
}
