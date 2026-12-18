import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hashRefreshToken, signAccessToken, verifyAccessToken } from "../src/auth/tokens.js";
import { computeFullJitterDelayMs } from "../src/workers/worker.js";
import { TOKEN_BUCKET_LUA } from "../src/redis/rate-limiter.js";

describe("API Core Algorithms", () => {
  it("signs and verifies JWT access tokens", () => {
    const token = signAccessToken({
      sub: "550e8400-e29b-41d4-a716-446655440000",
      email: "dev@syncboard.io",
    });
    const claims = verifyAccessToken(token);
    assert.equal(claims.sub, "550e8400-e29b-41d4-a716-446655440000");
    assert.equal(claims.email, "dev@syncboard.io");
  });

  it("hashes refresh tokens deterministically with HMAC-SHA256", () => {
    const h1 = hashRefreshToken("raw-token-abc");
    const h2 = hashRefreshToken("raw-token-abc");
    const h3 = hashRefreshToken("raw-token-xyz");
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);
    assert.equal(h1.length, 64);
  });

  it("computes bounded exponential backoff with full jitter", () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const cap = 16_000;
      const delay = computeFullJitterDelayMs(attempt, 1000, cap);
      assert.ok(delay >= 0 && delay < cap, `delay=${delay} out of range`);
    }
  });

  it("defines atomic Redis Lua Token Bucket script", () => {
    assert.ok(TOKEN_BUCKET_LUA.includes("HMGET"));
    assert.ok(TOKEN_BUCKET_LUA.includes("HMSET"));
    assert.ok(TOKEN_BUCKET_LUA.includes("EXPIRE"));
  });
});
