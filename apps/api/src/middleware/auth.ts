import type { FastifyReply, FastifyRequest } from "fastify";
import {
  hasPermission,
  type Permission,
  type WorkspaceRole,
} from "@syncboard/shared";
import { verifyAccessToken } from "../auth/tokens.js";
import { getEnv } from "../config/env.js";
import { getPool } from "../db/pool.js";
import { getDemoStore } from "../demo/store.js";
import { getRedisClient } from "../redis/client.js";

const PERMISSION_CACHE_TTL_SEC = 300; // 5 minutes; invalidated on role change

export interface AuthenticatedRequest extends FastifyRequest {
  userId: string;
  userEmail: string;
  workspaceId?: string;
  workspaceRole?: WorkspaceRole;
}

export function permissionCacheKey(
  workspaceId: string,
  userId: string
): string {
  return `perm:${workspaceId}:${userId}`;
}

export async function invalidateWorkspaceRoleCache(
  workspaceId: string,
  userId: string
): Promise<void> {
  if (getEnv().DEMO_MODE) return;
  try {
    await getRedisClient().del(permissionCacheKey(workspaceId, userId));
  } catch {
    // Non-fatal if Redis is briefly unavailable
  }
}

export async function getMemberRole(
  workspaceId: string,
  userId: string
): Promise<WorkspaceRole | null> {
  if (getEnv().DEMO_MODE) {
    return getDemoStore().members.get(`${workspaceId}:${userId}`)?.role ?? null;
  }

  const cacheKey = permissionCacheKey(workspaceId, userId);
  const redis = getRedisClient();

  try {
    const cached = await redis.get(cacheKey);
    if (cached === "NONE") return null;
    if (cached) return cached as WorkspaceRole;
  } catch {
    // Fall back to PostgreSQL on cache read error
  }

  const res = await getPool().query<{ role: WorkspaceRole }>(
    `SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`,
    [workspaceId, userId]
  );

  const role = res.rows[0]?.role ?? null;

  try {
    await redis.set(
      cacheKey,
      role ?? "NONE",
      "EX",
      role ? PERMISSION_CACHE_TTL_SEC : 60
    );
  } catch {
    // Ignore cache write errors
  }

  return role;
}

export async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    reply.code(401).send({ error: "Missing bearer token" });
    return;
  }

  try {
    const token = authHeader.slice(7);
    const claims = verifyAccessToken(token);
    const req = request as AuthenticatedRequest;
    req.userId = claims.sub;
    req.userEmail = claims.email;
  } catch {
    reply.code(401).send({ error: "Invalid or expired access token" });
  }
}

export function requireWorkspacePermission(permission: Permission) {
  return async function rbacGuard(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const req = request as AuthenticatedRequest;
    if (!req.userId) {
      await requireAuth(request, reply);
      if (reply.sent) return;
    }

    const params = request.params as { workspaceId?: string };
    const workspaceId = params.workspaceId;
    if (!workspaceId) {
      reply.code(400).send({ error: "workspaceId route parameter required" });
      return;
    }

    const role = await getMemberRole(workspaceId, req.userId);
    if (!role) {
      reply
        .code(403)
        .send({ error: "You are not a member of this workspace" });
      return;
    }

    if (!hasPermission(role, permission)) {
      reply.code(403).send({
        error: `Role '${role}' lacks permission '${permission}'`,
      });
      return;
    }

    req.workspaceId = workspaceId;
    req.workspaceRole = role;
  };
}
