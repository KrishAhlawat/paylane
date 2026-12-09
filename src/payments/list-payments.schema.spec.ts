import { encodeCursor } from "./list-cursor";
import {
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  listPaymentsSchema,
} from "./list-payments.schema";

const parse = (q: unknown) => listPaymentsSchema.safeParse(q);

describe("listPaymentsSchema", () => {
  it("defaults to the default limit with no filters", () => {
    const r = parse({});
    expect(r.success && r.data).toEqual({ limit: DEFAULT_LIST_LIMIT });
  });

  it("coerces limit from the query string", () => {
    const r = parse({ limit: "50" });
    expect(r.success && r.data.limit).toBe(50);
  });

  it.each(["0", "-1", "1.5", "abc", String(MAX_LIST_LIMIT + 1)])(
    "rejects limit=%s",
    (limit) => {
      expect(parse({ limit }).success).toBe(false);
    },
  );

  it("accepts every payment status and rejects unknown ones", () => {
    for (const status of [
      "CREATED",
      "AUTHORIZED",
      "CAPTURED",
      "PARTIALLY_REFUNDED",
      "REFUNDED",
      "VOIDED",
      "FAILED",
    ]) {
      expect(parse({ status }).success).toBe(true);
    }
    expect(parse({ status: "captured" }).success).toBe(false);
    expect(parse({ status: ["CAPTURED", "FAILED"] }).success).toBe(false);
  });

  it("decodes a valid cursor", () => {
    const c = { createdAt: new Date("2026-12-09T00:00:00.000Z"), id: "pay_1" };
    const r = parse({ cursor: encodeCursor(c) });
    expect(r.success && r.data.cursor).toEqual(c);
  });

  it("rejects a malformed cursor", () => {
    const r = parse({ cursor: "garbage" });
    expect(r.success).toBe(false);
    expect(!r.success && r.error.issues[0].message).toBe("invalid cursor");
  });

  it("parses ISO dates and rejects bare numbers or dates without a zone", () => {
    const r = parse({
      created_gte: "2026-12-01T00:00:00Z",
      created_lte: "2026-12-31T23:59:59+05:30",
    });
    expect(r.success && r.data.created_gte).toEqual(
      new Date("2026-12-01T00:00:00.000Z"),
    );
    expect(parse({ created_gte: "5" }).success).toBe(false);
    expect(parse({ created_gte: "2026-12-01" }).success).toBe(false);
    expect(parse({ created_gte: "2026-12-01T00:00:00" }).success).toBe(false);
  });

  it("rejects a range where gte is after lte", () => {
    expect(
      parse({
        created_gte: "2026-12-31T00:00:00Z",
        created_lte: "2026-12-01T00:00:00Z",
      }).success,
    ).toBe(false);
  });

  it("rejects unknown parameters", () => {
    expect(parse({ staus: "CAPTURED" }).success).toBe(false);
  });
});