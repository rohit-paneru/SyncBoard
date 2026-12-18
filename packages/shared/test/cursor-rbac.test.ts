import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { encodeCursor, decodeCursor } from "../src/cursor.js";
import { hasPermission, canManageTargetRole } from "../src/rbac.js";

describe("Cursor Pagination & RBAC", () => {
  it("round-trips keyset cursor safely", () => {
    const original = {
      createdAt: "2026-12-17T07:00:00.000Z",
      id: "550e8400-e29b-41d4-a716-446655440000",
    };
    const encoded = encodeCursor(original);
    assert.deepEqual(decodeCursor(encoded), original);
  });

  it("throws on tampered cursor", () => {
    assert.throws(() => decodeCursor("not-valid-base64-json"));
  });

  it("enforces RBAC permission matrix and hierarchy", () => {
    assert.equal(hasPermission("OWNER", "workspace:billing"), true);
    assert.equal(hasPermission("ADMIN", "workspace:billing"), false);
    assert.equal(hasPermission("ADMIN", "members:manage"), true);
    assert.equal(hasPermission("MEMBER", "tasks:write"), true);
    assert.equal(hasPermission("VIEWER", "tasks:write"), false);
    assert.equal(hasPermission("VIEWER", "tasks:read"), true);

    assert.equal(canManageTargetRole("OWNER", "ADMIN"), true);
    assert.equal(canManageTargetRole("OWNER", "OWNER"), false);
    assert.equal(canManageTargetRole("ADMIN", "ADMIN"), false);
    assert.equal(canManageTargetRole("ADMIN", "MEMBER"), true);
  });
});
