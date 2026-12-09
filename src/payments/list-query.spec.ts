import { decodeCursor } from "./list-cursor";
import { buildListQuery, toListPage } from "./list-query";

const base = { limit: 20 };

describe("buildListQuery", () => {
  it("scopes to the merchant, orders newest first, and over-fetches by one", () => {
    expect(buildListQuery("m_1", { limit: 5 })).toEqual({
      where: { merchantId: "m_1" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 6,
    });
  });

  it("adds status and date range filters", () => {
    const gte = new Date("2026-12-01T00:00:00Z");
    const lte = new Date("2026-12-31T00:00:00Z");
    const { where } = buildListQuery("m_1", {
      ...base,
      status: "CAPTURED",
      created_gte: gte,
      created_lte: lte,
    });
    expect(where).toEqual({
      merchantId: "m_1",
      status: "CAPTURED",
      createdAt: { gte, lte },
    });
  });

  it("omits createdAt when only a one-sided range is given", () => {
    const gte = new Date("2026-12-01T00:00:00Z");
    const { where } = buildListQuery("m_1", { ...base, created_gte: gte });
    expect(where.createdAt).toEqual({ gte });
  });

  it("resumes strictly after the cursor, with an id tie-break", () => {
    const cursor = { createdAt: new Date("2026-12-09T06:00:00.000Z"), id: "pay_5" };
    const { where } = buildListQuery("m_1", { ...base, cursor });
    expect(where.OR).toEqual([
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: "pay_5" } },
    ]);
  });

  it("never lets the cursor widen the merchant scope", () => {
    const cursor = { createdAt: new Date(), id: "someone_elses_payment" };
    expect(buildListQuery("m_1", { ...base, cursor }).where.merchantId).toBe("m_1");
  });
});

describe("toListPage", () => {
  const row = (n: number) => ({
    id: `pay_${n}`,
    createdAt: new Date(Date.UTC(2026, 11, 9, 0, 0, 0, 1000 - n)),
  });
  const id = (r: { id: string }) => r.id;

  it("returns everything and no cursor when the rows fit in one page", () => {
    const page = toListPage([row(1), row(2)], 5, id);
    expect(page).toEqual({
      object: "list",
      data: ["pay_1", "pay_2"],
      has_more: false,
      next_cursor: null,
    });
  });

  it("an exactly full page with nothing after it is not has_more", () => {
    const page = toListPage([row(1), row(2)], 2, id);
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
  });

  it("drops the extra row and points the cursor at the last row returned", () => {
    const rows = [row(1), row(2), row(3)]; // limit 2 -> row 3 is only the probe
    const page = toListPage(rows, 2, id);
    expect(page.data).toEqual(["pay_1", "pay_2"]);
    expect(page.has_more).toBe(true);
    expect(decodeCursor(page.next_cursor!)).toEqual({
      createdAt: rows[1].createdAt,
      id: "pay_2",
    });
  });

  it("handles an empty result", () => {
    expect(toListPage([], 20, id)).toEqual({
      object: "list",
      data: [],
      has_more: false,
      next_cursor: null,
    });
  });
});