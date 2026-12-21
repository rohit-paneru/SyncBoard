import type { Server as HttpServer } from "node:http";
import { Server as SocketIOServer, type Socket } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import type { RealtimeEvent } from "@syncboard/shared";
import { getEnv } from "../config/env.js";
import { verifyAccessToken } from "../auth/tokens.js";
import { getMemberRole } from "../middleware/auth.js";
import { createPubSubClients } from "../redis/client.js";

let io: SocketIOServer | null = null;
let pubSubCleanup: (() => Promise<void>) | null = null;

export function workspaceRoom(workspaceId: string): string {
  return `workspace:${workspaceId}`;
}

export async function initRealtimeServer(
  httpServer: HttpServer
): Promise<SocketIOServer> {
  const env = getEnv();
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: env.CORS_ORIGIN.split(","),
      credentials: true,
    },
    transports: ["websocket", "polling"],
  });

  if (!env.DEMO_MODE) {
    try {
      const { pubClient, subClient } = createPubSubClients();
      io.adapter(createAdapter(pubClient, subClient));
      pubSubCleanup = async () => {
        await Promise.all([pubClient.quit(), subClient.quit()]);
      };
    } catch (err) {
      console.warn(
        "Socket.io Redis adapter unavailable; falling back to local adapter",
        err
      );
    }
  }

  // Authenticate every WebSocket handshake via JWT
  io.use((socket, next) => {
    const token =
      (socket.handshake.auth?.token as string | undefined) ||
      socket.handshake.headers.authorization?.replace(/^Bearer\s+/i, "");

    if (!token) {
      return next(new Error("UNAUTHORIZED"));
    }

    try {
      const claims = verifyAccessToken(token);
      socket.data.userId = claims.sub;
      socket.data.email = claims.email;
      next();
    } catch {
      next(new Error("INVALID_TOKEN"));
    }
  });

  io.on("connection", (socket: Socket) => {
    const userId = socket.data.userId as string;

    socket.on("workspace:join", async (workspaceId: string, ack?: (res: { ok: boolean; error?: string }) => void) => {
      if (typeof workspaceId !== "string") {
        ack?.({ ok: false, error: "Invalid workspaceId" });
        return;
      }
      const role = await getMemberRole(workspaceId, userId);
      if (!role) {
        ack?.({ ok: false, error: "Forbidden" });
        return;
      }
      await socket.join(workspaceRoom(workspaceId));
      ack?.({ ok: true });
    });

    socket.on("workspace:leave", async (workspaceId: string) => {
      if (typeof workspaceId === "string") {
        await socket.leave(workspaceRoom(workspaceId));
      }
    });
  });

  return io;
}

export function emitWorkspaceEvent(
  workspaceId: string,
  event: RealtimeEvent
): void {
  if (!io) return;
  io.to(workspaceRoom(workspaceId)).emit(event.type, event);
}

export async function closeRealtimeServer(): Promise<void> {
  if (io) {
    await io.close();
    io = null;
  }
  if (pubSubCleanup) {
    await pubSubCleanup();
    pubSubCleanup = null;
  }
}
