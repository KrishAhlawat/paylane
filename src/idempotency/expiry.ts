const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** How long a stored response can be replayed, from IDEMPOTENCY_TTL_MS. */
export function idempotencyTtlMs(raw = process.env.IDEMPOTENCY_TTL_MS): number {
  if (raw === undefined || raw === "") return DEFAULT_TTL_MS;
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(
      `IDEMPOTENCY_TTL_MS must be a positive whole number, got "${raw}"`,
    );
  }
  return ms;
}