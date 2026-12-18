export const WORKSPACE_ROLES = ["OWNER", "ADMIN", "MEMBER", "VIEWER"] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export type Permission =
  | "workspace:delete"
  | "workspace:billing"
  | "members:manage"
  | "projects:write"
  | "tasks:write"
  | "tasks:read";

const ROLE_RANK: Record<WorkspaceRole, number> = {
  OWNER: 4,
  ADMIN: 3,
  MEMBER: 2,
  VIEWER: 1,
};

const ROLE_PERMISSIONS: Record<WorkspaceRole, ReadonlySet<Permission>> = {
  OWNER: new Set<Permission>([
    "workspace:delete",
    "workspace:billing",
    "members:manage",
    "projects:write",
    "tasks:write",
    "tasks:read",
  ]),
  ADMIN: new Set<Permission>([
    "members:manage",
    "projects:write",
    "tasks:write",
    "tasks:read",
  ]),
  MEMBER: new Set<Permission>(["tasks:write", "tasks:read"]),
  VIEWER: new Set<Permission>(["tasks:read"]),
};

export function hasPermission(
  role: WorkspaceRole,
  permission: Permission
): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

export function isRoleAtLeast(
  role: WorkspaceRole,
  minimumRole: WorkspaceRole
): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimumRole];
}

export function canManageTargetRole(
  actorRole: WorkspaceRole,
  targetRole: WorkspaceRole
): boolean {
  if (actorRole === "OWNER") return targetRole !== "OWNER";
  if (actorRole === "ADMIN") {
    return targetRole === "MEMBER" || targetRole === "VIEWER";
  }
  return false;
}
