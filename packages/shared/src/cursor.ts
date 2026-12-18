export interface KeysetCursor {
  createdAt: string; // ISO-8601 timestamp
  id: string;        // UUID tie-breaker
}

export function encodeCursor(cursor: KeysetCursor): string {
  const payload = JSON.stringify({
    c: cursor.createdAt,
    i: cursor.id,
  });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeCursor(raw: string): KeysetCursor {
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded) as { c?: unknown; i?: unknown };
    if (
      typeof parsed.c !== "string" ||
      typeof parsed.i !== "string" ||
      Number.isNaN(Date.parse(parsed.c))
    ) {
      throw new Error("Invalid cursor structure");
    }
    return { createdAt: parsed.c, id: parsed.i };
  } catch {
    throw new Error("Malformed pagination cursor");
  }
}
