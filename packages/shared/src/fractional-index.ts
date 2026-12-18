/**
 * Base-62 LexoRank / Fractional Indexing for O(1) Kanban card reordering.
 *
 * Alphabet is strictly ordered under ASCII / PostgreSQL COLLATE "C":
 * '0' (48) < '9' (57) < 'A' (65) < 'Z' (90) < 'a' (97) < 'z' (122)
 */
export const BASE62_DIGITS =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = BASE62_DIGITS.length; // 62
export const DEFAULT_REBALANCE_THRESHOLD = 32;

function validateKey(key: string, label: string): void {
  if (key.length === 0) {
    throw new Error(`${label} cannot be empty string; pass null instead`);
  }
  if (key.endsWith("0")) {
    throw new Error(`${label} ("${key}") must not end with '0'`);
  }
  for (let i = 0; i < key.length; i++) {
    if (BASE62_DIGITS.indexOf(key[i]) === -1) {
      throw new Error(`${label} contains invalid base-62 char: "${key[i]}"`);
    }
  }
}

function midpointBetween(a: string, b: string | null): string {
  let i = 0;
  let prefix = "";

  while (true) {
    const digitA = i < a.length ? BASE62_DIGITS.indexOf(a[i]) : 0;
    const digitB =
      b === null ? BASE : i < b.length ? BASE62_DIGITS.indexOf(b[i]) : 0;

    if (digitA === digitB) {
      prefix += BASE62_DIGITS[digitA];
      i++;
      continue;
    }

    if (digitB - digitA >= 2) {
      const mid = Math.floor((digitA + digitB) / 2);
      return prefix + BASE62_DIGITS[mid];
    }

    // Adjacent digits (digitB - digitA === 1):
    // Keep digitA and choose any suffix strictly greater than a.slice(i + 1).
    // Because digitA < digitB, any suffix appended here remains strictly < b.
    prefix += BASE62_DIGITS[digitA];
    const tailA = i + 1 < a.length ? a.slice(i + 1) : "";
    return prefix + midpointBetween(tailA, null);
  }
}

/**
 * Generates a fractional index key strictly between `a` and `b` in ASCII ("C") order.
 * Pass `null` for `a` to insert at the beginning, or `null` for `b` to insert at the end.
 */
export function generateKeyBetween(
  a: string | null,
  b: string | null
): string {
  if (a !== null) validateKey(a, "lowerBound");
  if (b !== null) validateKey(b, "upperBound");
  if (a !== null && b !== null && a >= b) {
    throw new Error(`Invalid bounds: "${a}" must be strictly < "${b}"`);
  }

  return midpointBetween(a ?? "", b);
}

/**
 * Generates `n` evenly-spaced fractional index keys strictly between `a` and `b`.
 * Used for initial seeding and background column rebalancing.
 */
export function generateNKeysBetween(
  a: string | null,
  b: string | null,
  n: number
): string[] {
  if (n <= 0) return [];
  if (n === 1) return [generateKeyBetween(a, b)];

  // Recursive midpoint splitting keeps generated key lengths minimal & balanced.
  const midIdx = Math.floor(n / 2);
  const midKey = generateKeyBetween(a, b);
  const left = generateNKeysBetween(a, midKey, midIdx);
  const right = generateNKeysBetween(midKey, b, n - midIdx - 1);
  return [...left, midKey, ...right];
}

export function needsRebalance(
  key: string,
  threshold: number = DEFAULT_REBALANCE_THRESHOLD
): boolean {
  return key.length > threshold;
}
