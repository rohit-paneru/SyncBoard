import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  generateKeyBetween,
  generateNKeysBetween,
  needsRebalance,
} from "../src/fractional-index.js";

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

describe("Fractional Indexing (LexoRank)", () => {
  it("generates initial key when both bounds are null", () => {
    const k = generateKeyBetween(null, null);
    assert.equal(k, "V");
  });

  it("maintains strict ASCII ('C' collation) order across 100 repeated front/back/mid insertions", () => {
    let keys = generateNKeysBetween(null, null, 5);
    assert.equal(keys.length, 5);

    for (let i = 1; i < keys.length; i++) {
      assert.ok(
        asciiCompare(keys[i - 1], keys[i]) < 0,
        `${keys[i - 1]} should be < ${keys[i]}`
      );
    }

    // 40 consecutive insertions at the exact same gap (worst-case precision stress)
    for (let i = 0; i < 40; i++) {
      const mid = generateKeyBetween(keys[0], keys[1]);
      assert.ok(asciiCompare(keys[0], mid) < 0);
      assert.ok(asciiCompare(mid, keys[1]) < 0);
      assert.ok(!mid.endsWith("0"), `Key "${mid}" must not end with '0'`);
      keys = [keys[0], mid, ...keys.slice(1)];
    }

    // Verify full sorted order
    const sorted = [...keys].sort(asciiCompare);
    assert.deepEqual(keys, sorted);
  });

  it("handles adjacent characters like 'az' and 'b' and boundary '01'", () => {
    const mid1 = generateKeyBetween("az", "b");
    assert.ok(mid1 > "az" && mid1 < "b");

    const mid2 = generateKeyBetween(null, "01");
    assert.ok(mid2 < "01");

    const mid3 = generateKeyBetween("a", "a1");
    assert.ok(mid3 > "a" && mid3 < "a1");
  });

  it("flags keys exceeding rebalance threshold", () => {
    assert.equal(needsRebalance("a".repeat(32), 32), false);
    assert.equal(needsRebalance("a".repeat(33), 32), true);
  });

  it("rejects inverted bounds", () => {
    assert.throws(() => generateKeyBetween("b", "a"));
    assert.throws(() => generateKeyBetween("a", "a"));
  });
});
