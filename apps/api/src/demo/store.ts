import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import {
  generateNKeysBetween,
  type PlanTier,
  type TaskDTO,
  type TaskStatus,
  type WorkspaceRole,
} from "@syncboard/shared";

export interface DemoUser {
  id: string;
  email: string;
  passwordHash: string;
  fullName: string;
}

export interface DemoWorkspace {
  id: string;
  name: string;
  slug: string;
  planTier: PlanTier;
  createdBy: string;
  createdAt: string;
}

export interface DemoMember {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  joinedAt: string;
}

export interface DemoInvitation {
  tokenHash: string;
  workspaceId: string;
  email: string;
  role: WorkspaceRole;
  expiresAt: Date;
  acceptedAt: Date | null;
}

export interface DemoProject {
  id: string;
  workspaceId: string;
  name: string;
  key: string;
  description: string | null;
  createdAt: string;
}

export interface DemoAuditLog {
  id: string;
  workspaceId: string;
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface DemoRefreshMeta {
  userId: string;
  email: string;
  familyId: string;
  used: boolean;
  expiresAtMs: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

class DemoStore {
  users = new Map<string, DemoUser>();
  usersByEmail = new Map<string, DemoUser>();
  workspaces = new Map<string, DemoWorkspace>();
  members = new Map<string, DemoMember>(); // key: `${workspaceId}:${userId}`
  invitations = new Map<string, DemoInvitation>();
  projects = new Map<string, DemoProject>();
  tasks = new Map<string, TaskDTO>();
  auditLogs: DemoAuditLog[] = [];
  refreshTokens = new Map<string, DemoRefreshMeta>();
  rateBuckets = new Map<string, BucketState>();
  private seeded = false;

  ensureSeeded(): void {
    if (this.seeded) return;
    this.seeded = true;

    const now = Date.now();
    const userId = "11111111-1111-4111-8111-111111111111";
    const wsId = "22222222-2222-4222-8222-222222222222";
    const projectId = "33333333-3333-4333-8333-333333333333";

    const demoUser: DemoUser = {
      id: userId,
      email: "demo@syncboard.io",
      passwordHash: bcrypt.hashSync("demo12345", 10),
      fullName: "Demo Engineer",
    };
    this.users.set(userId, demoUser);
    this.usersByEmail.set(demoUser.email, demoUser);

    this.workspaces.set(wsId, {
      id: wsId,
      name: "Acme Engineering",
      slug: "acme-engineering",
      planTier: "FREE",
      createdBy: userId,
      createdAt: new Date(now - 3600_000).toISOString(),
    });

    this.members.set(`${wsId}:${userId}`, {
      workspaceId: wsId,
      userId,
      role: "OWNER",
      joinedAt: new Date(now - 3600_000).toISOString(),
    });

    this.projects.set(projectId, {
      id: projectId,
      workspaceId: wsId,
      name: "Core Platform",
      key: "CORE",
      description: "Multi-tenant API, WebSockets & Billing",
      createdAt: new Date(now - 3500_000).toISOString(),
    });

    const seedTasks: Array<{
      title: string;
      status: TaskStatus;
      priority: number;
    }> = [
      { title: "Add Redis Lua Token Bucket rate limiter", status: "DONE", priority: 1 },
      { title: "Implement base-62 Fractional Indexing", status: "DONE", priority: 0 },
      { title: "Verify Stripe webhook HMAC & idempotency", status: "IN_REVIEW", priority: 1 },
      { title: "Wire Socket.io Redis Pub/Sub adapter", status: "IN_PROGRESS", priority: 1 },
      { title: "Enforce OCC version check on card move", status: "TODO", priority: 0 },
      { title: "Add cursor pagination to audit feed", status: "TODO", priority: 2 },
    ];

    const byStatus = new Map<TaskStatus, typeof seedTasks>();
    for (const item of seedTasks) {
      const list = byStatus.get(item.status) ?? [];
      list.push(item);
      byStatus.set(item.status, list);
    }

    let offsetMs = 60_000;
    for (const [status, items] of byStatus.entries()) {
      const keys = generateNKeysBetween(null, null, items.length);
      items.forEach((item, idx) => {
        const id = crypto.randomUUID();
        const ts = new Date(now - offsetMs).toISOString();
        offsetMs -= 5000;
        this.tasks.set(id, {
          id,
          workspaceId: wsId,
          projectId,
          title: item.title,
          description: null,
          status,
          priority: item.priority,
          position: keys[idx],
          assigneeId: userId,
          version: 1,
          createdAt: ts,
          updatedAt: ts,
        });
        this.auditLogs.push({
          id: crypto.randomUUID(),
          workspaceId: wsId,
          actorId: userId,
          action: "task.created",
          entityType: "task",
          entityId: id,
          metadata: { title: item.title, status },
          createdAt: ts,
        });
      });
    }
  }

  consumeTokenBucket(
    key: string,
    capacity: number,
    refillPerSecond: number,
    requested: number = 1
  ): { allowed: boolean; remaining: number; retryAfterMs: number } {
    const now = Date.now();
    const ratePerMs = refillPerSecond / 1000;
    const state = this.rateBuckets.get(key) ?? {
      tokens: capacity,
      lastRefillMs: now,
    };

    const elapsed = Math.max(0, now - state.lastRefillMs);
    state.tokens = Math.min(capacity, state.tokens + elapsed * ratePerMs);
    state.lastRefillMs = now;

    if (state.tokens >= requested) {
      state.tokens -= requested;
      this.rateBuckets.set(key, state);
      return {
        allowed: true,
        remaining: Math.floor(state.tokens),
        retryAfterMs: 0,
      };
    }

    this.rateBuckets.set(key, state);
    return {
      allowed: false,
      remaining: Math.floor(state.tokens),
      retryAfterMs: Math.ceil((requested - state.tokens) / ratePerMs),
    };
  }
}

let instance: DemoStore | null = null;

export function getDemoStore(): DemoStore {
  if (!instance) {
    instance = new DemoStore();
    instance.ensureSeeded();
  }
  return instance;
}
