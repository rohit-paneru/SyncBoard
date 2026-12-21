import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { RegisterSchema, LoginSchema } from "@syncboard/shared";
import { getPool } from "../db/pool.js";
import { getEnv } from "../config/env.js";
import { getDemoStore } from "../demo/store.js";
import {
  issueRefreshToken,
  revokeRefreshToken,
  rotateRefreshToken,
  signAccessToken,
} from "../auth/tokens.js";
import { createRateLimiterHook } from "../redis/rate-limiter.js";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth.js";

const REFRESH_COOKIE_NAME = "syncboard_rt";

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const authRateLimit = createRateLimiterHook({
    keyPrefix: "auth",
    capacity: 15,
    refillPerSecond: 0.25, // 15 burst, 1 req per 4s sustained
  });

  app.post(
    "/register",
    { preHandler: [authRateLimit] },
    async (request, reply) => {
      const parsed = RegisterSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: parsed.error.flatten() });
      }

      const { email, password, fullName } = parsed.data;
      const passwordHash = await bcrypt.hash(password, 12);
      const env = getEnv();

      let user: { id: string; email: string; full_name: string };
      if (env.DEMO_MODE) {
        const store = getDemoStore();
        if (store.usersByEmail.has(email.toLowerCase())) {
          return reply.code(409).send({ error: "Email already registered" });
        }
        const created = {
          id: crypto.randomUUID(),
          email: email.toLowerCase(),
          passwordHash,
          fullName,
        };
        store.users.set(created.id, created);
        store.usersByEmail.set(created.email, created);
        user = { id: created.id, email: created.email, full_name: created.fullName };
      } else {
        const pool = getPool();
        const existing = await pool.query(
          `SELECT id FROM users WHERE email = $1`,
          [email.toLowerCase()]
        );
        if ((existing.rowCount ?? 0) > 0) {
          return reply.code(409).send({ error: "Email already registered" });
        }

        const res = await pool.query<{
          id: string;
          email: string;
          full_name: string;
        }>(
          `INSERT INTO users (email, password_hash, full_name)
           VALUES ($1, $2, $3)
           RETURNING id, email, full_name`,
          [email.toLowerCase(), passwordHash, fullName]
        );
        user = res.rows[0];
      }

      const accessToken = signAccessToken({ sub: user.id, email: user.email });
      const { rawToken } = await issueRefreshToken(user.id, user.email);

      reply.setCookie(REFRESH_COOKIE_NAME, rawToken, {
        httpOnly: true,
        sameSite: "lax",
        secure: env.NODE_ENV === "production",
        path: "/api/auth",
        maxAge: env.REFRESH_TOKEN_TTL_SECONDS,
      });

      return reply.code(201).send({
        accessToken,
        user: {
          id: user.id,
          email: user.email,
          fullName: user.full_name,
        },
      });
    }
  );

  app.post("/login", { preHandler: [authRateLimit] }, async (request, reply) => {
    const parsed = LoginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }

    const { email, password } = parsed.data;
    const env = getEnv();

    let user:
      | { id: string; email: string; password_hash: string; full_name: string }
      | undefined;

    if (env.DEMO_MODE) {
      const found = getDemoStore().usersByEmail.get(email.toLowerCase());
      if (found) {
        user = {
          id: found.id,
          email: found.email,
          password_hash: found.passwordHash,
          full_name: found.fullName,
        };
      }
    } else {
      const res = await getPool().query<{
        id: string;
        email: string;
        password_hash: string;
        full_name: string;
      }>(
        `SELECT id, email, password_hash, full_name FROM users WHERE email = $1`,
        [email.toLowerCase()]
      );
      user = res.rows[0];
    }

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return reply.code(401).send({ error: "Invalid email or password" });
    }

    const accessToken = signAccessToken({ sub: user.id, email: user.email });
    const { rawToken } = await issueRefreshToken(user.id, user.email);

    reply.setCookie(REFRESH_COOKIE_NAME, rawToken, {
      httpOnly: true,
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      path: "/api/auth",
      maxAge: env.REFRESH_TOKEN_TTL_SECONDS,
    });

    return {
      accessToken,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.full_name,
      },
    };
  });

  app.post("/refresh", async (request, reply) => {
    const rawToken = request.cookies[REFRESH_COOKIE_NAME];
    if (!rawToken) {
      return reply.code(401).send({ error: "Missing refresh token cookie" });
    }

    try {
      const rotated = await rotateRefreshToken(rawToken);
      const env = getEnv();
      reply.setCookie(REFRESH_COOKIE_NAME, rotated.refreshToken, {
        httpOnly: true,
        sameSite: "lax",
        secure: env.NODE_ENV === "production",
        path: "/api/auth",
        maxAge: env.REFRESH_TOKEN_TTL_SECONDS,
      });

      return { accessToken: rotated.accessToken };
    } catch (err) {
      reply.clearCookie(REFRESH_COOKIE_NAME, { path: "/api/auth" });
      const msg = err instanceof Error ? err.message : "REFRESH_FAILED";
      return reply.code(401).send({ error: msg });
    }
  });

  app.post("/logout", async (request, reply) => {
    const rawToken = request.cookies[REFRESH_COOKIE_NAME];
    if (rawToken) {
      await revokeRefreshToken(rawToken);
    }
    reply.clearCookie(REFRESH_COOKIE_NAME, { path: "/api/auth" });
    return { ok: true };
  });

  app.get("/me", { preHandler: [requireAuth] }, async (request, reply) => {
    const req = request as AuthenticatedRequest;
    if (getEnv().DEMO_MODE) {
      const u = getDemoStore().users.get(req.userId);
      if (!u) return reply.code(404).send({ error: "User not found" });
      return { id: u.id, email: u.email, fullName: u.fullName };
    }
    const res = await getPool().query<{
      id: string;
      email: string;
      full_name: string;
    }>(`SELECT id, email, full_name FROM users WHERE id = $1`, [req.userId]);
    if (!res.rows[0]) {
      return reply.code(404).send({ error: "User not found" });
    }
    return {
      id: res.rows[0].id,
      email: res.rows[0].email,
      fullName: res.rows[0].full_name,
    };
  });
}
