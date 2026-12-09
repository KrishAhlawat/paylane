import { decodeCursor, encodeCursor } from "./list-cursor";

const cursor = {
  createdAt: new Date("2026-12-09T06:30:15.123Z"),
  id: "0b8f6d4e-6a52-4c0e-9d33-1f6f7e6f2a10",
};

const b64 = (v: unknown) =>
  Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString(
    "base64url",
  );

describe("list cursor", () => {
  it("round-trips, keeping millisecond precision", () => {
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it("is URL-safe", () => {
    expect(encodeCursor(cursor)).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it.each([
    ["not base64 json", "%%%"],
    ["empty string", ""],
    ["json that is not an object", b64("42")],
    ["null", b64("null")],
    ["missing fields", b64({ t: "2026-12-09T06:30:15.123Z" })],
    ["wrong field types", b64({ t: 1, i: 2 })],
    ["empty id", b64({ t: "2026-12-09T06:30:15.123Z", i: "" })],
    ["oversized id", b64({ t: "2026-12-09T06:30:15.123Z", i: "x".repeat(65) })],
    ["invalid date", b64({ t: "nope", i: "abc" })],
    ["date Date() accepts but we never emit", b64({ t: "5", i: "abc" })],
  ])("rejects %s", (_name, raw) => {
    expect(decodeCursor(raw)).toBeNull();
  });
});