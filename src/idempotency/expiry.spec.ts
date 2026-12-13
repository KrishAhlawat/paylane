import { idempotencyTtlMs } from "./expiry";

describe("idempotencyTtlMs", () => {
  it("defaults to 24 hours", () => {
    expect(idempotencyTtlMs("")).toBe(86_400_000);
  });

  it("reads a positive integer", () => {
    expect(idempotencyTtlMs("5000")).toBe(5000);
  });

  it.each(["0", "-1", "1.5", "24h"])("rejects %s", (raw) => {
    expect(() => idempotencyTtlMs(raw)).toThrow("IDEMPOTENCY_TTL_MS");
  });
});