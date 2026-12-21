import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  CreateWorkspaceSchema,
  InviteMemberSchema,
  UpdateMemberRoleSchema,
  canManageTargetRole,
  type WorkspaceRole,
} from "@syncboard/shared";
import { getPool, withTransaction } from "../db/pool.js";
import {
  invalidateWorkspaceRoleCache,
  requireAuth,
  requireWorkspacePermission,
  type AuthenticatedRequest,
} from "../middleware/auth.js";
import { emitWorkspaceEvent } from "../realtime/socket.js";
import { getNotificationQueue } from "../workers/queue.js";
import { createUpgradeCheckoutSession } from "../services/billing.service.js";
import { getEnv } from "../config/env.js";
import { getDemoStore } from "../demo/store.js";

export async function workspaceRoutes(app: FastifyInstance): Promise<void> {
  // List user's workspaces
  app.get("/", { preHandler: [requireAuth] }, async (request) => {
    const req = request as AuthenticatedRequest;
    if (getEnv().DEMO_MODE) {
      const store = getDemoStore();
      const workspaces = Array.from(store.members.values())
        .filter((m) => m.userId === req.userId)
        .map((m) => {
          const w = store.workspaces.get(m.workspaceId)!;
          return {
            id: w.id,
            name: w.name,
            slug: w.slug,
            planTier: w.planTier,
            role: m.role,
            createdAt: w.createdAt,
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { workspaces };
    }
    const res = await getPool().query<{
      id: string;
      name: string;
      slug: string;
      plan_tier: string;
      role: WorkspaceRole;
      created_at: Date;
    }>(
      `SELECT w.id, w.name, w.slug, w.plan_tier, wm.role, w.created_at
       FROM workspaces w
       JOIN workspace_members wm ON wm.workspace_id = w.id
       WHERE wm.user_id = $1
       ORDER BY w.created_at DESC`,
      [req.userId]
    );

    return {
      workspaces: res.rows.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        planTier: r.plan_tier,
        role: r.role,
        createdAt: r.created_at.toISOString(),
      })),
    };
  });

  // Create workspace (creator becomes OWNER)
  app.post("/", { preHandler: [requireAuth] }, async (request, reply) => {
    const req = request as AuthenticatedRequest;
    const parsed = CreateWorkspaceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const { name, slug } = parsed.data;
    if (getEnv().DEMO_MODE) {
      const store = getDemoStore();
      for (const w of store.workspaces.values()) {
        if (w.slug === slug) {
          return reply.code(409).send({ error: "Workspace slug already exists" });
        }
      }
      const ws = {
        id: crypto.randomUUID(),
        name,
        slug,
        planTier: "FREE" as const,
        createdBy: req.userId,
        createdAt: new Date().toISOString(),
      };
      store.workspaces.set(ws.id, ws);
      store.members.set(`${ws.id}:${req.userId}`, {
        workspaceId: ws.id,
        userId: req.userId,
        role: "OWNER",
        joinedAt: ws.createdAt,
      });
      return reply.code(201).send({
        workspace: {
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          planTier: ws.planTier,
          role: "OWNER",
          createdAt: ws.createdAt,
        },
      });
    }

    try {
      const ws = await withTransaction(async (client) => {
        const created = await client.query<{
          id: string;
          name: string;
          slug: string;
          plan_tier: string;
          created_at: Date;
        }>(
          `INSERT INTO workspaces (name, slug, created_by)
           VALUES ($1, $2, $3)
           RETURNING id, name, slug, plan_tier, created_at`,
          [name, slug, req.userId]
        );
        const row = created.rows[0];

        await client.query(
          `INSERT INTO workspace_members (workspace_id, user_id, role)
           VALUES ($1, $2, 'OWNER')`,
          [row.id, req.userId]
        );

        return row;
      });

      return reply.code(201).send({
        workspace: {
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          planTier: ws.plan_tier,
          role: "OWNER",
          createdAt: ws.created_at.toISOString(),
        },
      });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      if (pgErr.code === "23505") {
        return reply.code(409).send({ error: "Workspace slug already exists" });
      }
      throw err;
    }
  });

  // List workspace members
  app.get(
    "/:workspaceId/members",
    { preHandler: [requireWorkspacePermission("tasks:read")] },
    async (request) => {
      const req = request as AuthenticatedRequest;
      const res = await getPool().query<{
        user_id: string;
        email: string;
        full_name: string;
        role: WorkspaceRole;
        joined_at: Date;
      }>(
        `SELECT u.id AS user_id, u.email, u.full_name, wm.role, wm.joined_at
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
         WHERE wm.workspace_id = $1
         ORDER BY wm.joined_at ASC`,
        [req.workspaceId!]
      );

      return {
        members: res.rows.map((r) => ({
          userId: r.user_id,
          email: r.email,
          fullName: r.full_name,
          role: r.role,
          joinedAt: r.joined_at.toISOString(),
        })),
      };
    }
  );

  // Invite a user by email
  app.post(
    "/:workspaceId/invitations",
    { preHandler: [requireWorkspacePermission("members:manage")] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const parsed = InviteMemberSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      const rawToken = crypto.randomBytes(24).toString("base64url");
      const tokenHash = crypto
        .createHash("sha256")
        .update(rawToken)
        .digest("hex");
      const expiresAt = new Date(Date.now() + 72 * 3600 * 1000);

      if (getEnv().DEMO_MODE) {
        getDemoStore().invitations.set(tokenHash, {
          tokenHash,
          workspaceId: req.workspaceId!,
          email: parsed.data.email.toLowerCase(),
          role: parsed.data.role,
          expiresAt,
          acceptedAt: null,
        });
        return reply.code(201).send({
          inviteToken: rawToken,
          expiresAt: expiresAt.toISOString(),
        });
      }

      await getPool().query(
        `INSERT INTO invitations (workspace_id, email, role, token_hash, invited_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          req.workspaceId!,
          parsed.data.email.toLowerCase(),
          parsed.data.role,
          tokenHash,
          req.userId,
          expiresAt,
        ]
      );

      try {
        await getNotificationQueue().add("notify.invite", {
          workspaceId: req.workspaceId!,
          recipientUserId: req.userId,
          recipientEmail: parsed.data.email.toLowerCase(),
          type: "WORKSPACE_INVITE",
          title: `You were invited to join a SyncBoard workspace as ${parsed.data.role}`,
          payload: { inviteToken: rawToken, role: parsed.data.role },
        });
      } catch {
        // Non-fatal
      }

      return reply.code(201).send({
        inviteToken: rawToken,
        expiresAt: expiresAt.toISOString(),
      });
    }
  );

  // Accept invitation
  app.post(
    "/invitations/:token/accept",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const { token } = request.params as { token: string };
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

      const workspaceId = await withTransaction(async (client) => {
        const invRes = await client.query<{
          id: string;
          workspace_id: string;
          email: string;
          role: WorkspaceRole;
          expires_at: Date;
          accepted_at: Date | null;
        }>(
          `SELECT id, workspace_id, email, role, expires_at, accepted_at
           FROM invitations
           WHERE token_hash = $1
           FOR UPDATE`,
          [tokenHash]
        );

        const inv = invRes.rows[0];
        if (!inv || inv.accepted_at || inv.expires_at < new Date()) {
          return null;
        }
        if (inv.email !== req.userEmail.toLowerCase()) {
          throw new Error("INVITE_EMAIL_MISMATCH");
        }

        await client.query(
          `INSERT INTO workspace_members (workspace_id, user_id, role)
           VALUES ($1, $2, $3)
           ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
          [inv.workspace_id, req.userId, inv.role]
        );

        await client.query(
          `UPDATE invitations SET accepted_at = NOW() WHERE id = $1`,
          [inv.id]
        );

        return inv.workspace_id;
      }).catch((err: Error) => {
        if (err.message === "INVITE_EMAIL_MISMATCH") return "MISMATCH" as const;
        throw err;
      });

      if (workspaceId === "MISMATCH") {
        return reply
          .code(403)
          .send({ error: "Invitation was issued for a different email" });
      }
      if (!workspaceId) {
        return reply
          .code(404)
          .send({ error: "Invitation is invalid or expired" });
      }

      await invalidateWorkspaceRoleCache(workspaceId, req.userId);
      return { workspaceId, joined: true };
    }
  );

  // Update member role with instant Redis permission cache invalidation
  app.patch(
    "/:workspaceId/members/:targetUserId",
    { preHandler: [requireWorkspacePermission("members:manage")] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const { targetUserId } = request.params as { targetUserId: string };
      const parsed = UpdateMemberRoleSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      if (!canManageTargetRole(req.workspaceRole!, parsed.data.role)) {
        return reply
          .code(403)
          .send({ error: "Insufficient role hierarchy to assign this role" });
      }

      const res = await getPool().query(
        `UPDATE workspace_members SET role = $1
         WHERE workspace_id = $2 AND user_id = $3 AND role <> 'OWNER'`,
        [parsed.data.role, req.workspaceId!, targetUserId]
      );

      if ((res.rowCount ?? 0) === 0) {
        return reply
          .code(404)
          .send({ error: "Member not found or cannot modify OWNER" });
      }

      await invalidateWorkspaceRoleCache(req.workspaceId!, targetUserId);
      return { updated: true, role: parsed.data.role };
    }
  );

  // Remove member (instant permission revocation + WS event)
  app.delete(
    "/:workspaceId/members/:targetUserId",
    { preHandler: [requireWorkspacePermission("members:manage")] },
    async (request, reply) => {
      const req = request as AuthenticatedRequest;
      const { targetUserId } = request.params as { targetUserId: string };

      const res = await getPool().query(
        `DELETE FROM workspace_members
         WHERE workspace_id = $1 AND user_id = $2 AND role <> 'OWNER'`,
        [req.workspaceId!, targetUserId]
      );

      if ((res.rowCount ?? 0) === 0) {
        return reply
          .code(404)
          .send({ error: "Member not found or cannot remove OWNER" });
      }

      await invalidateWorkspaceRoleCache(req.workspaceId!, targetUserId);
      emitWorkspaceEvent(req.workspaceId!, {
        type: "membership:revoked",
        workspaceId: req.workspaceId!,
        userId: targetUserId,
      });

      return { removed: true };
    }
  );

  // Stripe Upgrade Checkout Session (OWNER only)
  app.post(
    "/:workspaceId/billing/checkout",
    { preHandler: [requireWorkspacePermission("workspace:billing")] },
    async (request) => {
      const req = request as AuthenticatedRequest;
      if (getEnv().DEMO_MODE) {
        const ws = getDemoStore().workspaces.get(req.workspaceId!);
        if (ws) ws.planTier = "PRO";
        return { url: null, sessionId: "demo_session", demoUpgraded: true };
      }
      const origin = getEnv().CORS_ORIGIN.split(",")[0];
      const session = await createUpgradeCheckoutSession({
        workspaceId: req.workspaceId!,
        actorEmail: req.userEmail,
        successUrl: `${origin}/?billing=success`,
        cancelUrl: `${origin}/?billing=cancelled`,
      });
      return session;
    }
  );
}
