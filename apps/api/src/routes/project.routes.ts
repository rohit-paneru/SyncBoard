import type { FastifyInstance } from "fastify";
import { CreateProjectSchema } from "@syncboard/shared";
import { withTenantTransaction } from "../db/pool.js";
import {
  requireWorkspacePermission,
  type AuthenticatedRequest,
} from "../middleware/auth.js";

export async function projectRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/:workspaceId/projects",
    { preHandler: [requireWorkspacePermission("tasks:read")] },
    async (request) => {
      const req = request as AuthenticatedRequest;
      const projects = await withTenantTransaction(
        req.workspaceId!,
        async (client) => {
          const res = await client.query<{
            id: string;
            workspace_id: string;
            name: string;
            key: string;
            description: string | null;
            created_at: Date;
          }>(
            `SELECT id, workspace_id, name, key, description, created_at
             FROM projects
             WHERE workspace_id = $1
             ORDER BY created_at DESC`,
            [req.workspaceId!]
          );
          return res.rows.map((r) => ({
            id: r.id,
            workspaceId: r.workspace_id,
            name: r.name,
            key: r.key,
            description: r.description,
            createdAt: r.created_at.toISOString(),
          }));
        }
      );

      return { projects };
    }
  );

  app.post(
    "/:workspaceId/projects",
    { preHandler: [requireWorkspacePermission("projects:write")] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const parsed = CreateProjectSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      try {
        const project = await withTenantTransaction(
          req.workspaceId!,
          async (client) => {
            // Enforce FREE plan limit (max 2 projects)
            const wsRes = await client.query<{ plan_tier: string }>(
              `SELECT plan_tier FROM workspaces WHERE id = $1`,
              [req.workspaceId!]
            );
            const planTier = wsRes.rows[0]?.plan_tier ?? "FREE";
            if (planTier === "FREE") {
              const countRes = await client.query<{ count: string }>(
                `SELECT COUNT(*)::text AS count FROM projects WHERE workspace_id = $1`,
                [req.workspaceId!]
              );
              if (Number(countRes.rows[0].count) >= 2) {
                throw new Error("FREE_PLAN_PROJECT_LIMIT");
              }
            }

            const res = await client.query<{
              id: string;
              workspace_id: string;
              name: string;
              key: string;
              description: string | null;
              created_at: Date;
            }>(
              `INSERT INTO projects (workspace_id, name, key, description)
               VALUES ($1, $2, $3, $4)
               RETURNING id, workspace_id, name, key, description, created_at`,
              [
                req.workspaceId!,
                parsed.data.name,
                parsed.data.key,
                parsed.data.description ?? null,
              ]
            );
            const r = res.rows[0];
            return {
              id: r.id,
              workspaceId: r.workspace_id,
              name: r.name,
              key: r.key,
              description: r.description,
              createdAt: r.created_at.toISOString(),
            };
          }
        );

        return reply.code(201).send({ project });
      } catch (err: unknown) {
        if (err instanceof Error && err.message === "FREE_PLAN_PROJECT_LIMIT") {
          return reply.code(402).send({
            error: "Free plan allows up to 2 projects. Upgrade to PRO.",
            code: "PLAN_LIMIT_REACHED",
          });
        }
        const pgErr = err as { code?: string };
        if (pgErr.code === "23505") {
          return reply
            .code(409)
            .send({ error: "Project key already exists in this workspace" });
        }
        throw err;
      }
    }
  );
}
