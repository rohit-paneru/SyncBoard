import { z } from "zod";
import { WORKSPACE_ROLES } from "./rbac.js";

export const TASK_STATUSES = [
  "TODO",
  "IN_PROGRESS",
  "IN_REVIEW",
  "DONE",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const PLAN_TIERS = ["FREE", "PRO"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];

export const RegisterSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(128),
  fullName: z.string().min(2).max(100),
});

export const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const CreateWorkspaceSchema = z.object({
  name: z.string().min(2).max(100),
  slug: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/, "Slug must be lowercase alphanumeric and hyphens"),
});

export const InviteMemberSchema = z.object({
  email: z.string().email(),
  role: z.enum(["ADMIN", "MEMBER", "VIEWER"]),
});

export const UpdateMemberRoleSchema = z.object({
  role: z.enum(WORKSPACE_ROLES),
});

export const CreateProjectSchema = z.object({
  name: z.string().min(2).max(100),
  key: z
    .string()
    .min(2)
    .max(10)
    .regex(/^[A-Z0-9]+$/, "Project key must be uppercase alphanumeric"),
  description: z.string().max(1000).optional(),
});

export const CreateTaskSchema = z.object({
  projectId: z.string().uuid(),
  title: z.string().min(1).max(255),
  description: z.string().max(5000).optional(),
  status: z.enum(TASK_STATUSES).default("TODO"),
  priority: z.number().int().min(0).max(3).default(2),
  assigneeId: z.string().uuid().nullable().optional(),
});

export const MoveTaskSchema = z.object({
  status: z.enum(TASK_STATUSES),
  prevPosition: z.string().min(1).max(64).nullable(),
  nextPosition: z.string().min(1).max(64).nullable(),
  expectedVersion: z.number().int().positive(),
  clientMutationId: z.string().uuid().optional(),
});

export const UpdateTaskSchema = z.object({
  title: z.string().min(1).max(255).optional(),
  description: z.string().max(5000).nullable().optional(),
  priority: z.number().int().min(0).max(3).optional(),
  assigneeId: z.string().uuid().nullable().optional(),
  expectedVersion: z.number().int().positive(),
  clientMutationId: z.string().uuid().optional(),
});

export interface TaskDTO {
  id: string;
  workspaceId: string;
  projectId: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: number;
  position: string;
  assigneeId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskMovedEvent {
  type: "task:moved";
  workspaceId: string;
  projectId: string;
  task: TaskDTO;
  clientMutationId?: string;
}

export interface TaskCreatedEvent {
  type: "task:created";
  workspaceId: string;
  projectId: string;
  task: TaskDTO;
}

export interface TaskUpdatedEvent {
  type: "task:updated";
  workspaceId: string;
  projectId: string;
  task: TaskDTO;
  clientMutationId?: string;
}

export interface TaskDeletedEvent {
  type: "task:deleted";
  workspaceId: string;
  projectId: string;
  taskId: string;
}

export type RealtimeEvent =
  | TaskMovedEvent
  | TaskCreatedEvent
  | TaskUpdatedEvent
  | TaskDeletedEvent
  | { type: "membership:revoked"; workspaceId: string; userId: string };
