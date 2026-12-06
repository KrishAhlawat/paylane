import { MAX_ATTEMPTS, backoffMs } from "./backoff";

describe("backoffMs", () => {
  it("doubles each time", () => {
    expect([1, 2, 3, 4].map(backoffMs)).toEqual([30_000, 60_000, 120_000, 240_000]);
  });

  it("is capped at one hour", () => {
    expect(backoffMs(20)).toBe(3_600_000);
  });

  it("gives up after a fixed number of attempts", () => {
    expect(MAX_ATTEMPTS).toBeGreaterThan(1);
  });
});