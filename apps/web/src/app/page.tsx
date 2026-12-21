"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import {
  TASK_STATUSES,
  generateKeyBetween,
  hasPermission,
  type RealtimeEvent,
  type TaskDTO,
  type TaskStatus,
  type WorkspaceRole,
} from "@syncboard/shared";
import {
  Activity,
  CreditCard,
  FolderPlus,
  LogOut,
  Plus,
  Shield,
  UserPlus,
  Zap,
} from "lucide-react";
import { ApiError, apiFetch, getAccessToken, setAccessToken } from "@/lib/api";

interface User {
  id: string;
  email: string;
  fullName: string;
}

interface Workspace {
  id: string;
  name: string;
  slug: string;
  planTier: "FREE" | "PRO";
  role: WorkspaceRole;
}

interface Project {
  id: string;
  name: string;
  key: string;
}

interface AuditItem {
  id: string;
  action: string;
  actorName: string | null;
  createdAt: string;
  metadata: Record<string, unknown>;
}

const WS_URL = process.env.NEXT_PUBLIC_WS_URL || "http://localhost:4000";

const STATUS_LABELS: Record<TaskStatus, string> = {
  TODO: "To Do",
  IN_PROGRESS: "In Progress",
  IN_REVIEW: "In Review",
  DONE: "Done",
};

const PRIORITY_BADGES: Record<number, { label: string; cls: string }> = {
  0: { label: "Urgent", cls: "bg-red-500/20 text-red-300 border-red-500/30" },
  1: { label: "High", cls: "bg-amber-500/20 text-amber-300 border-amber-500/30" },
  2: { label: "Medium", cls: "bg-sky-500/20 text-sky-300 border-sky-500/30" },
  3: { label: "Low", cls: "bg-zinc-700/40 text-zinc-300 border-zinc-600" },
};

export default function SyncBoardApp() {
  const [user, setUser] = useState<User | null>(null);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [authForm, setAuthForm] = useState({ email: "", password: "", fullName: "" });
  const [banner, setBanner] = useState<string | null>(null);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWsId, setActiveWsId] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<TaskDTO[]>([]);
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);

  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [newTaskPriority, setNewTaskPriority] = useState<number>(2);
  const [showActivity, setShowActivity] = useState(false);
  const [auditItems, setAuditItems] = useState<AuditItem[]>([]);
  const [auditCursor, setAuditCursor] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  const socketRef = useRef<Socket | null>(null);
  const pendingMutations = useRef<Set<string>>(new Set());

  const activeWs = useMemo(
    () => workspaces.find((w) => w.id === activeWsId) ?? null,
    [workspaces, activeWsId]
  );

  const loadWorkspaces = useCallback(async () => {
    const res = await apiFetch<{ workspaces: Workspace[] }>("/api/workspaces");
    setWorkspaces(res.workspaces);
    if (res.workspaces.length > 0 && !activeWsId) {
      setActiveWsId(res.workspaces[0].id);
    }
  }, [activeWsId]);

  const loadProjects = useCallback(async (wsId: string) => {
    const res = await apiFetch<{ projects: Project[] }>(
      `/api/workspaces/${wsId}/projects`
    );
    setProjects(res.projects);
    setActiveProjectId(res.projects[0]?.id ?? null);
  }, []);

  const loadTasks = useCallback(async (wsId: string, projectId: string) => {
    const res = await apiFetch<{ tasks: TaskDTO[] }>(
      `/api/workspaces/${wsId}/projects/${projectId}/tasks`
    );
    setTasks(res.tasks);
  }, []);

  // Attempt silent session restore on mount via HttpOnly refresh cookie
  useEffect(() => {
    (async () => {
      try {
        const refreshed = await apiFetch<{ accessToken: string }>(
          "/api/auth/refresh",
          { method: "POST" },
          false
        );
        setAccessToken(refreshed.accessToken);
        const me = await apiFetch<User>("/api/auth/me");
        setUser(me);
        await loadWorkspaces();
      } catch {
        // User not logged in
      }
    })();
  }, [loadWorkspaces]);

  useEffect(() => {
    if (activeWsId) {
      void loadProjects(activeWsId);
    }
  }, [activeWsId, loadProjects]);

  useEffect(() => {
    if (activeWsId && activeProjectId) {
      void loadTasks(activeWsId, activeProjectId);
    } else {
      setTasks([]);
    }
  }, [activeWsId, activeProjectId, loadTasks]);

  // Real-time Socket.io connection scoped to active workspace
  useEffect(() => {
    const token = getAccessToken();
    if (!user || !token || !activeWsId) return;

    const socket = io(WS_URL, {
      auth: { token },
      transports: ["websocket", "polling"],
    });
    socketRef.current = socket;

    socket.on("connect", () => {
      setWsConnected(true);
      socket.emit("workspace:join", activeWsId);
    });

    socket.on("disconnect", () => setWsConnected(false));

    socket.on("task:created", (evt: Extract<RealtimeEvent, { type: "task:created" }>) => {
      if (evt.projectId !== activeProjectId) return;
      setTasks((prev) =>
        prev.some((t) => t.id === evt.task.id) ? prev : [...prev, evt.task]
      );
    });

    socket.on("task:moved", (evt: Extract<RealtimeEvent, { type: "task:moved" }>) => {
      if (evt.clientMutationId && pendingMutations.current.has(evt.clientMutationId)) {
        pendingMutations.current.delete(evt.clientMutationId);
      }
      if (evt.projectId !== activeProjectId) return;
      setTasks((prev) =>
        prev.map((t) => (t.id === evt.task.id ? evt.task : t))
      );
    });

    socket.on("task:updated", (evt: Extract<RealtimeEvent, { type: "task:updated" }>) => {
      if (evt.projectId !== activeProjectId) return;
      setTasks((prev) =>
        prev.map((t) => (t.id === evt.task.id ? evt.task : t))
      );
    });

    socket.on("membership:revoked", (evt: Extract<RealtimeEvent, { type: "membership:revoked" }>) => {
      if (evt.userId === user.id) {
        setBanner("Your access to this workspace was revoked by an administrator.");
        void loadWorkspaces();
      }
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
      setWsConnected(false);
    };
  }, [user, activeWsId, activeProjectId, loadWorkspaces]);

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBanner(null);
    try {
      const endpoint =
        authMode === "login" ? "/api/auth/login" : "/api/auth/register";
      const res = await apiFetch<{ accessToken: string; user: User }>(
        endpoint,
        {
          method: "POST",
          body: JSON.stringify(
            authMode === "login"
              ? { email: authForm.email, password: authForm.password }
              : authForm
          ),
        },
        false
      );
      setAccessToken(res.accessToken);
      setUser(res.user);
      await loadWorkspaces();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Authentication failed");
    }
  }

  async function handleDemoLogin() {
    setBanner(null);
    try {
      const res = await apiFetch<{ accessToken: string; user: User }>(
        "/api/auth/login",
        {
          method: "POST",
          body: JSON.stringify({
            email: "demo@syncboard.io",
            password: "demo12345",
          }),
        },
        false
      );
      setAccessToken(res.accessToken);
      setUser(res.user);
      await loadWorkspaces();
    } catch (err) {
      setBanner(
        err instanceof Error
          ? err.message
          : "Demo account not seeded (start API with DEMO_MODE=true)"
      );
    }
  }

  async function handleCreateWorkspace() {
    const name = window.prompt("Workspace name (e.g., Acme Engineering):");
    if (!name) return;
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "");
    try {
      const res = await apiFetch<{ workspace: Workspace }>("/api/workspaces", {
        method: "POST",
        body: JSON.stringify({ name, slug }),
      });
      setWorkspaces((prev) => [res.workspace, ...prev]);
      setActiveWsId(res.workspace.id);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Failed to create workspace");
    }
  }

  async function handleCreateProject() {
    if (!activeWsId) return;
    const name = window.prompt("Project name (e.g., Core API):");
    if (!name) return;
    const key = name
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 6) || "PROJ";
    try {
      const res = await apiFetch<{ project: Project }>(
        `/api/workspaces/${activeWsId}/projects`,
        {
          method: "POST",
          body: JSON.stringify({ name, key }),
        }
      );
      setProjects((prev) => [res.project, ...prev]);
      setActiveProjectId(res.project.id);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Failed to create project");
    }
  }

  async function handleCreateTask(e: React.FormEvent) {
    e.preventDefault();
    if (!activeWsId || !activeProjectId || !newTaskTitle.trim()) return;
    try {
      const res = await apiFetch<{ task: TaskDTO }>(
        `/api/workspaces/${activeWsId}/tasks`,
        {
          method: "POST",
          body: JSON.stringify({
            projectId: activeProjectId,
            title: newTaskTitle.trim(),
            status: "TODO",
            priority: newTaskPriority,
          }),
        }
      );
      setNewTaskTitle("");
      setTasks((prev) =>
        prev.some((t) => t.id === res.task.id) ? prev : [...prev, res.task]
      );
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Failed to create task");
    }
  }

  async function handleChangePriority(task: TaskDTO, priority: number) {
    if (!activeWsId || task.priority === priority) return;
    const clientMutationId = crypto.randomUUID();
    pendingMutations.current.add(clientMutationId);
    const snapshot = tasks;

    setTasks((prev) =>
      prev.map((t) => (t.id === task.id ? { ...t, priority } : t))
    );

    try {
      const res = await apiFetch<{ task: TaskDTO }>(
        `/api/workspaces/${activeWsId}/tasks/${task.id}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            priority,
            expectedVersion: task.version,
            clientMutationId,
          }),
        }
      );
      setTasks((prev) =>
        prev.map((t) => (t.id === res.task.id ? res.task : t))
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const serverState = err.body.serverState as TaskDTO | null;
        setBanner(
          "Conflict detected: another teammate updated this task first. Board synced to latest state."
        );
        if (serverState) {
          setTasks((prev) =>
            prev.map((t) => (t.id === serverState.id ? serverState : t))
          );
          return;
        }
      } else {
        setBanner(err instanceof Error ? err.message : "Failed to update priority");
      }
      setTasks(snapshot);
    }
  }

  /**
   * Optimistic UI drag-and-drop powered by Fractional Indexing + OCC rollback on 409.
   */
  async function handleDropOnColumn(targetStatus: TaskStatus, insertIndex?: number) {
    if (!draggingTaskId || !activeWsId) return;
    const dragged = tasks.find((t) => t.id === draggingTaskId);
    setDraggingTaskId(null);
    if (!dragged) return;

    const columnTasks = tasks
      .filter((t) => t.status === targetStatus && t.id !== dragged.id)
      .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));

    const idx = insertIndex ?? columnTasks.length;
    const prevPosition = idx > 0 ? columnTasks[idx - 1].position : null;
    const nextPosition = idx < columnTasks.length ? columnTasks[idx].position : null;
    const optimisticPosition = generateKeyBetween(prevPosition, nextPosition);
    const clientMutationId = crypto.randomUUID();

    pendingMutations.current.add(clientMutationId);
    const snapshot = tasks;

    // 1. Optimistic update (0ms perceived latency)
    setTasks((prev) =>
      prev.map((t) =>
        t.id === dragged.id
          ? { ...t, status: targetStatus, position: optimisticPosition }
          : t
      )
    );

    try {
      const res = await apiFetch<{ task: TaskDTO }>(
        `/api/workspaces/${activeWsId}/tasks/${dragged.id}/move`,
        {
          method: "PATCH",
          body: JSON.stringify({
            status: targetStatus,
            prevPosition,
            nextPosition,
            expectedVersion: dragged.version,
            clientMutationId,
          }),
        }
      );
      setTasks((prev) =>
        prev.map((t) => (t.id === res.task.id ? res.task : t))
      );
    } catch (err) {
      // 2. Rollback or reconcile on 409 Conflict (OCC)
      if (err instanceof ApiError && err.status === 409) {
        const serverState = err.body.serverState as TaskDTO | null;
        setBanner(
          "Conflict detected: another teammate updated this task first. Board synced to latest state."
        );
        if (serverState) {
          setTasks((prev) =>
            prev.map((t) => (t.id === serverState.id ? serverState : t))
          );
          return;
        }
      } else {
        setBanner(err instanceof Error ? err.message : "Failed to move task");
      }
      setTasks(snapshot);
    }
  }

  async function handleInviteMember() {
    if (!activeWsId) return;
    const email = window.prompt("Teammate email to invite:");
    if (!email) return;
    const role = (window.prompt("Role (ADMIN, MEMBER, VIEWER):", "MEMBER") || "MEMBER").toUpperCase();
    try {
      const res = await apiFetch<{ inviteToken: string }>(
        `/api/workspaces/${activeWsId}/invitations`,
        {
          method: "POST",
          body: JSON.stringify({ email, role }),
        }
      );
      setBanner(`Invite created! Dev token: ${res.inviteToken}`);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Invite failed");
    }
  }

  async function handleUpgradeBilling() {
    if (!activeWsId) return;
    try {
      const res = await apiFetch<{ url: string | null; demoUpgraded?: boolean }>(
        `/api/workspaces/${activeWsId}/billing/checkout`,
        { method: "POST" }
      );
      if (res.demoUpgraded) {
        setBanner("Workspace upgraded to PRO tier in Demo Mode!");
        await loadWorkspaces();
        return;
      }
      if (res.url) {
        window.location.href = res.url;
      } else {
        setBanner("Stripe Checkout URL not returned (configure STRIPE_SECRET_KEY).");
      }
    } catch (err) {
      setBanner(err instanceof Error ? err.message : "Checkout failed");
    }
  }

  async function loadActivity(nextCursor?: string | null) {
    if (!activeWsId) return;
    const qs = nextCursor ? `?cursor=${encodeURIComponent(nextCursor)}` : "";
    const res = await apiFetch<{
      items: AuditItem[];
      nextCursor: string | null;
    }>(`/api/workspaces/${activeWsId}/activity${qs}`);
    setAuditItems((prev) => (nextCursor ? [...prev, ...res.items] : res.items));
    setAuditCursor(res.nextCursor);
  }

  async function handleLogout() {
    await apiFetch("/api/auth/logout", { method: "POST" });
    setAccessToken(null);
    setUser(null);
    setWorkspaces([]);
    setActiveWsId(null);
  }

  if (!user) {
    return (
      <main className="flex min-h-screen items-center justify-center p-6">
        <div className="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-900/80 p-8 shadow-2xl">
          <div className="mb-6 flex items-center gap-2">
            <Zap className="h-6 w-6 text-indigo-400" />
            <h1 className="text-xl font-semibold">SyncBoard</h1>
          </div>
          <p className="mb-6 text-sm text-zinc-400">
            Multi-tenant project tracker with real-time Kanban sync, RBAC, and Fractional Indexing.
          </p>
          {banner && (
            <div className="mb-4 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-300">
              {banner}
            </div>
          )}
          <form onSubmit={handleAuthSubmit} className="space-y-4">
            {authMode === "register" && (
              <input
                type="text"
                required
                placeholder="Full Name"
                value={authForm.fullName}
                onChange={(e) => setAuthForm({ ...authForm, fullName: e.target.value })}
                className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-indigo-500"
              />
            )}
            <input
              type="email"
              required
              placeholder="Work Email"
              value={authForm.email}
              onChange={(e) => setAuthForm({ ...authForm, email: e.target.value })}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-indigo-500"
            />
            <input
              type="password"
              required
              minLength={8}
              placeholder="Password (min 8 chars)"
              value={authForm.password}
              onChange={(e) => setAuthForm({ ...authForm, password: e.target.value })}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm outline-none focus:border-indigo-500"
            />
            <button
              type="submit"
              className="w-full rounded-lg bg-indigo-600 py-2 text-sm font-medium text-white hover:bg-indigo-500"
            >
              {authMode === "login" ? "Sign In" : "Create Account"}
            </button>
          </form>
          <button
            type="button"
            onClick={() => void handleDemoLogin()}
            className="mt-3 w-full rounded-lg border border-emerald-500/40 bg-emerald-500/10 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20"
          >
            Launch Instant Demo (demo@syncboard.io)
          </button>
          <button
            onClick={() => setAuthMode(authMode === "login" ? "register" : "login")}
            className="mt-4 w-full text-center text-xs text-zinc-400 hover:text-zinc-200"
          >
            {authMode === "login"
              ? "Need an account? Register"
              : "Already have an account? Sign in"}
          </button>
        </div>
      </main>
    );
  }

  return (
    <div className="flex min-h-screen flex-col">
      {/* Top Navbar */}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 bg-zinc-950 px-6 py-3">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2 font-semibold">
            <Zap className="h-5 w-5 text-indigo-400" />
            <span>SyncBoard</span>
          </div>

          <select
            value={activeWsId ?? ""}
            onChange={(e) => setActiveWsId(e.target.value)}
            className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-sm"
          >
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} ({w.planTier})
              </option>
            ))}
          </select>

          <button
            onClick={handleCreateWorkspace}
            className="rounded-md border border-zinc-700 px-2.5 py-1.5 text-xs hover:bg-zinc-800"
          >
            + Workspace
          </button>

          {activeWs && (
            <span className="inline-flex items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-0.5 text-xs text-indigo-300">
              <Shield className="h-3 w-3" /> {activeWs.role}
            </span>
          )}

          <span
            className={`text-xs ${
              wsConnected ? "text-emerald-400" : "text-zinc-500"
            }`}
          >
            ● {wsConnected ? "Live" : "Offline"}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {activeWs && hasPermission(activeWs.role, "members:manage") && (
            <button
              onClick={handleInviteMember}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 px-3 py-1.5 text-xs hover:bg-zinc-800"
            >
              <UserPlus className="h-3.5 w-3.5" /> Invite
            </button>
          )}
          {activeWs &&
            hasPermission(activeWs.role, "workspace:billing") &&
            activeWs.planTier === "FREE" && (
              <button
                onClick={handleUpgradeBilling}
                className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500"
              >
                <CreditCard className="h-3.5 w-3.5" /> Upgrade Pro
              </button>
            )}
          <button
            onClick={() => {
              const next = !showActivity;
              setShowActivity(next);
              if (next) void loadActivity(null);
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 px-3 py-1.5 text-xs hover:bg-zinc-800"
          >
            <Activity className="h-3.5 w-3.5" /> Activity
          </button>
          <button
            onClick={handleLogout}
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {banner && (
        <div className="flex items-center justify-between border-b border-amber-500/30 bg-amber-500/10 px-6 py-2 text-xs text-amber-200">
          <span>{banner}</span>
          <button onClick={() => setBanner(null)} className="underline">
            Dismiss
          </button>
        </div>
      )}

      {/* Project Subbar */}
      {activeWs && (
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800/80 bg-zinc-900/40 px-6 py-3">
          <div className="flex items-center gap-2">
            {projects.map((p) => (
              <button
                key={p.id}
                onClick={() => setActiveProjectId(p.id)}
                className={`rounded-md px-3 py-1 text-xs font-medium ${
                  p.id === activeProjectId
                    ? "bg-indigo-600 text-white"
                    : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                }`}
              >
                {p.key} · {p.name}
              </button>
            ))}
            {hasPermission(activeWs.role, "projects:write") && (
              <button
                onClick={handleCreateProject}
                className="inline-flex items-center gap-1 rounded-md border border-dashed border-zinc-700 px-2.5 py-1 text-xs text-zinc-400 hover:text-zinc-200"
              >
                <FolderPlus className="h-3.5 w-3.5" /> New Project
              </button>
            )}
          </div>

          {activeProjectId && hasPermission(activeWs.role, "tasks:write") && (
            <form onSubmit={handleCreateTask} className="flex items-center gap-2">
              <input
                type="text"
                placeholder="New task title..."
                value={newTaskTitle}
                onChange={(e) => setNewTaskTitle(e.target.value)}
                className="w-64 rounded-md border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs outline-none focus:border-indigo-500"
              />
              <select
                aria-label="New task priority"
                value={newTaskPriority}
                onChange={(e) => setNewTaskPriority(Number(e.target.value))}
                className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs outline-none focus:border-indigo-500"
              >
                <option value={0}>Urgent</option>
                <option value={1}>High</option>
                <option value={2}>Medium</option>
                <option value={3}>Low</option>
              </select>
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
              >
                <Plus className="h-3.5 w-3.5" /> Add Task
              </button>
            </form>
          )}
        </div>
      )}

      {/* Main Content */}
      <div className="flex flex-1 overflow-x-auto p-6 gap-4">
        {!activeProjectId ? (
          <div className="m-auto text-center text-sm text-zinc-500">
            Create a workspace and project to start managing tasks in real time.
          </div>
        ) : (
          <div className="grid flex-1 grid-cols-1 gap-4 md:grid-cols-4">
            {TASK_STATUSES.map((status) => {
              const colTasks = tasks
                .filter((t) => t.status === status)
                .sort((a, b) =>
                  a.position < b.position ? -1 : a.position > b.position ? 1 : 0
                );

              return (
                <div
                  key={status}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => void handleDropOnColumn(status)}
                  className="flex min-h-[420px] flex-col rounded-xl border border-zinc-800 bg-zinc-900/50 p-3"
                >
                  <div className="mb-3 flex items-center justify-between px-1">
                    <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      {STATUS_LABELS[status]}
                    </h2>
                    <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-400">
                      {colTasks.length}
                    </span>
                  </div>

                  <div className="flex flex-1 flex-col gap-2.5">
                    {colTasks.map((task, idx) => {
                      const badge = PRIORITY_BADGES[task.priority] ?? PRIORITY_BADGES[2];
                      const canWrite = activeWs
                        ? hasPermission(activeWs.role, "tasks:write")
                        : false;

                      return (
                        <div
                          key={task.id}
                          draggable={canWrite}
                          onDragStart={() => setDraggingTaskId(task.id)}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={(e) => {
                            e.stopPropagation();
                            void handleDropOnColumn(status, idx);
                          }}
                          className={`rounded-lg border border-zinc-800 bg-zinc-950 p-3 shadow-sm transition hover:border-zinc-700 ${
                            canWrite ? "cursor-grab active:cursor-grabbing" : ""
                          }`}
                        >
                          <div className="mb-2 flex items-center justify-between gap-2">
                            {canWrite ? (
                              <select
                                aria-label="Task priority"
                                value={task.priority}
                                onMouseDown={(e) => e.stopPropagation()}
                                onChange={(e) =>
                                  void handleChangePriority(task, Number(e.target.value))
                                }
                                className={`cursor-pointer rounded border px-1.5 py-0.5 text-[10px] font-medium outline-none bg-zinc-950 ${badge.cls}`}
                              >
                                <option value={0} className="bg-zinc-950 text-zinc-100">
                                  Urgent
                                </option>
                                <option value={1} className="bg-zinc-950 text-zinc-100">
                                  High
                                </option>
                                <option value={2} className="bg-zinc-950 text-zinc-100">
                                  Medium
                                </option>
                                <option value={3} className="bg-zinc-950 text-zinc-100">
                                  Low
                                </option>
                              </select>
                            ) : (
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${badge.cls}`}
                              >
                                {badge.label}
                              </span>
                            )}
                            <span className="font-mono text-[10px] text-zinc-500">
                              v{task.version} · {task.position}
                            </span>
                          </div>
                          <p className="text-sm font-medium text-zinc-100">
                            {task.title}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {showActivity && (
          <aside className="w-80 shrink-0 rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
            <h3 className="mb-3 text-sm font-semibold">Workspace Activity</h3>
            <div className="space-y-3">
              {auditItems.map((item) => (
                <div
                  key={item.id}
                  className="rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 text-xs"
                >
                  <div className="font-medium text-zinc-200">{item.action}</div>
                  <div className="mt-1 text-zinc-500">
                    {item.actorName ?? "System"} ·{" "}
                    {new Date(item.createdAt).toLocaleString()}
                  </div>
                </div>
              ))}
            </div>
            {auditCursor && (
              <button
                onClick={() => void loadActivity(auditCursor)}
                className="mt-4 w-full rounded-md border border-zinc-700 py-1.5 text-xs hover:bg-zinc-800"
              >
                Load Older Activity
              </button>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
