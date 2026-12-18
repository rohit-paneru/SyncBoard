CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Users
CREATE TABLE IF NOT EXISTS users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email         VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    full_name     VARCHAR(100) NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Workspaces (Tenants)
CREATE TABLE IF NOT EXISTS workspaces (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name          VARCHAR(100) NOT NULL,
    slug          VARCHAR(64) NOT NULL UNIQUE,
    plan_tier     VARCHAR(20) NOT NULL DEFAULT 'FREE' CHECK (plan_tier IN ('FREE', 'PRO')),
    created_by    UUID NOT NULL REFERENCES users(id),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Workspace Memberships (RBAC)
CREATE TABLE IF NOT EXISTS workspace_members (
    workspace_id  UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role          VARCHAR(20) NOT NULL CHECK (role IN ('OWNER', 'ADMIN', 'MEMBER', 'VIEWER')),
    joined_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workspace_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_workspace_members_user
    ON workspace_members (user_id, workspace_id);

-- 4. Invitations
CREATE TABLE IF NOT EXISTS invitations (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    email         VARCHAR(255) NOT NULL,
    role          VARCHAR(20) NOT NULL CHECK (role IN ('ADMIN', 'MEMBER', 'VIEWER')),
    token_hash    VARCHAR(64) NOT NULL UNIQUE,
    invited_by    UUID NOT NULL REFERENCES users(id),
    expires_at    TIMESTAMPTZ NOT NULL,
    accepted_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Projects
CREATE TABLE IF NOT EXISTS projects (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name          VARCHAR(100) NOT NULL,
    key           VARCHAR(10) NOT NULL,
    description   TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (workspace_id, key)
);

-- 6. Tasks (Kanban items with Fractional Index + Optimistic Concurrency Control)
CREATE TABLE IF NOT EXISTS tasks (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title         VARCHAR(255) NOT NULL,
    description   TEXT,
    status        VARCHAR(32) NOT NULL DEFAULT 'TODO' CHECK (status IN ('TODO', 'IN_PROGRESS', 'IN_REVIEW', 'DONE')),
    priority      SMALLINT NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3),
    position      VARCHAR(64) COLLATE "C" NOT NULL,
    assignee_id   UUID REFERENCES users(id) ON DELETE SET NULL,
    created_by    UUID NOT NULL REFERENCES users(id),
    version       INTEGER NOT NULL DEFAULT 1,
    deleted_at    TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Hot Kanban board lookup index (strict ASCII byte-order collation "C" on position)
CREATE INDEX IF NOT EXISTS idx_tasks_board_lookup
    ON tasks (workspace_id, project_id, status, position COLLATE "C")
    WHERE deleted_at IS NULL;

-- Keyset cursor feed index
CREATE INDEX IF NOT EXISTS idx_tasks_cursor_feed
    ON tasks (workspace_id, created_at DESC, id DESC)
    WHERE deleted_at IS NULL;

-- 7. Notifications
CREATE TABLE IF NOT EXISTS notifications (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type          VARCHAR(64) NOT NULL,
    title         VARCHAR(255) NOT NULL,
    payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    read_at       TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_unread
    ON notifications (workspace_id, user_id, created_at DESC)
    WHERE read_at IS NULL;

-- 8. Audit Logs (Keyset cursor paginated)
CREATE TABLE IF NOT EXISTS audit_logs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id  UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    actor_id      UUID REFERENCES users(id) ON DELETE SET NULL,
    action        VARCHAR(80) NOT NULL,
    entity_type   VARCHAR(40) NOT NULL,
    entity_id     UUID,
    metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_cursor
    ON audit_logs (workspace_id, created_at DESC, id DESC);

-- 9. Subscriptions (Stripe billing state with out-of-order timestamp guard)
CREATE TABLE IF NOT EXISTS subscriptions (
    workspace_id          UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    stripe_customer_id    VARCHAR(128) UNIQUE,
    stripe_subscription_id VARCHAR(128) UNIQUE,
    status                VARCHAR(32) NOT NULL DEFAULT 'inactive',
    plan_tier             VARCHAR(20) NOT NULL DEFAULT 'FREE' CHECK (plan_tier IN ('FREE', 'PRO')),
    last_stripe_event_at  TIMESTAMPTZ NOT NULL DEFAULT to_timestamp(0),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Idempotent Webhook Ledger
CREATE TABLE IF NOT EXISTS webhook_events (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider           VARCHAR(32) NOT NULL,
    provider_event_id  VARCHAR(128) NOT NULL UNIQUE,
    event_type         VARCHAR(100) NOT NULL,
    event_created_at   TIMESTAMPTZ NOT NULL,
    processed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Optional Defense-in-Depth PostgreSQL Row-Level Security (RLS)
-- Enabled on tenant-scoped tables when app sets `app.current_workspace_id` inside transactions.
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_projects') THEN
        CREATE POLICY tenant_isolation_projects ON projects
            USING (
                current_setting('app.current_workspace_id', true) IS NULL
                OR current_setting('app.current_workspace_id', true) = ''
                OR workspace_id = current_setting('app.current_workspace_id', true)::uuid
            );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_tasks') THEN
        CREATE POLICY tenant_isolation_tasks ON tasks
            USING (
                current_setting('app.current_workspace_id', true) IS NULL
                OR current_setting('app.current_workspace_id', true) = ''
                OR workspace_id = current_setting('app.current_workspace_id', true)::uuid
            );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_audit_logs') THEN
        CREATE POLICY tenant_isolation_audit_logs ON audit_logs
            USING (
                current_setting('app.current_workspace_id', true) IS NULL
                OR current_setting('app.current_workspace_id', true) = ''
                OR workspace_id = current_setting('app.current_workspace_id', true)::uuid
            );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'tenant_isolation_notifications') THEN
        CREATE POLICY tenant_isolation_notifications ON notifications
            USING (
                current_setting('app.current_workspace_id', true) IS NULL
                OR current_setting('app.current_workspace_id', true) = ''
                OR workspace_id = current_setting('app.current_workspace_id', true)::uuid
            );
    END IF;
END
$$;
