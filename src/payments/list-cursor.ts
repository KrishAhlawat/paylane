/**
 * Position in a newest-first payment list: the last row of the previous page.
 * Ordering is (createdAt DESC, id DESC); the id breaks ties between payments
 * created in the same millisecond, so no row is skipped or repeated.
 */
export interface ListCursor {
  createdAt: Date;
  id: string;
}

const MAX_ID_LENGTH = 64;

/** Opaque to clients: base64url of a small JSON object. */
export function encodeCursor(c: ListCursor): string {
  const json = JSON.stringify({ t: c.createdAt.toISOString(), i: c.id });
  return Buffer.from(json, "utf8").toString("base64url");
}

/** Returns null for anything that is not a cursor this module produced. */
export function decodeCursor(raw: string): ListCursor | null {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) return null;
    const { t, i } = parsed as { t?: unknown; i?: unknown };
    if (typeof t !== "string" || typeof i !== "string") return null;
    if (i.length === 0 || i.length > MAX_ID_LENGTH) return null;
    const createdAt = new Date(t);
    // Round-trip check rejects things like "5" that Date accepts but we never produce.
    if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== t) {
      return null;
    }
    return { createdAt, id: i };
  } catch {
    return null;
  }
}