# SyncBoard — Multi-Tenant SaaS Project Tracker

A production-grade, multi-tenant project tracker (Mini-Linear / Jira) built with **TypeScript, Node.js (Fastify), Next.js, PostgreSQL, Redis, Socket.io, BullMQ, and Stripe**.

## Architecture Highlights
- **Multi-Tenant Isolation & 4-Tier RBAC:** `OWNER`, `ADMIN`, `MEMBER`, `VIEWER` scoped by `workspace_id` with Redis cache-aside + instant permission revocation and optional PostgreSQL Row-Level Security (`ENABLE_PG_RLS=true`).
- **$O(1)$ Drag-and-Drop Reordering:** Base-62 **Fractional Indexing** (`packages/shared/src/fractional-index.ts`) with async BullMQ column rebalancing.
- **Optimistic Concurrency Control (OCC):** Atomic `version` column checks returning `409 Conflict` with latest server state to prevent lost updates.
- **Atomic Distributed Rate Limiting:** Single-round-trip **Redis Lua Token Bucket** (`apps/api/src/redis/rate-limiter.ts`).
- **Dual-Token Auth + Reuse Detection:** Short-lived JWT access tokens + HMAC-SHA256 hashed refresh tokens with automatic session-family revocation on replay.
- **Idempotent & Ordered Stripe Webhooks:** Raw-body HMAC verification, `UNIQUE(provider_event_id)` deduplication, and `last_stripe_event_at` out-of-order protection.
- **Real-Time Horizontal Scaling:** Socket.io + `@socket.io/redis-adapter` + `clientMutationId` optimistic UI reconciliation.

## Local Development

### 1. Start PostgreSQL & Redis
```bash
docker compose up -d postgres redis
```
*(Or point `DATABASE_URL` and `REDIS_URL` in `.env` to local instances.)*

### 2. Install Dependencies & Run Migrations
```bash
cp .env.example .env
npm install
npm run db:migrate
```

### 3. Run API, Worker, and Web Client
```bash
npm run dev:api
npm run dev:worker
npm run dev:web
```

### 4. Typecheck, Build & Test
```bash
npm run typecheck
npm run test
npm run build
```
