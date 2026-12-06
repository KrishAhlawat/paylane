export const MAX_ATTEMPTS = 6;

/**
 * Delay before the next attempt, given how many attempts have already failed.
 * 30s, 1m, 2m, 4m, 8m ... capped at 1 hour.
 */
export function backoffMs(failedAttempts: number): number {
  const base = 30_000 * 2 ** Math.max(0, failedAttempts - 1);
  return Math.min(base, 3_600_000);
}