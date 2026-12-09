import "dotenv/config";
import "reflect-metadata";
import { randomUUID } from "crypto";
import { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import request from "supertest";
import { AppModule } from "../src/app.module";
import {
  generateApiKey,
  generateWebhookSecret,
  hashApiKey,
} from "../src/auth/api-key";
import { encodeCursor } from "../src/payments/list-cursor";
import { PaymentStatus } from "../src/payments/payment-state-machine";
import { PrismaService } from "../src/prisma/prisma.service";

// Needs the dev database from `docker compose up -d` with migrations applied.
process.env.WEBHOOK_WORKER = "off";
process.env.RECOVERY_WORKER = "off";

interface TestMerchant {
  id: string;
  apiKey: string;
}

describe("GET /payments (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let alice: TestMerchant;
  let bob: TestMerchant;
  const merchantIds: string[] = [];
  const run = randomUUID().slice(0, 8);

  const BASE = Date.UTC(2026, 0, 1);
  const at = (ms: number) => new Date(BASE + ms);

  const createMerchant = async (label: string): Promise<TestMerchant> => {
    const apiKey = generateApiKey();
    const m = await prisma.merchant.create({
      data: {
        name: `e2e-list-${label}-${randomUUID()}`,
        apiKeyHash: hashApiKey(apiKey),
        webhookSecret: generateWebhookSecret(),
      },
    });
    merchantIds.push(m.id);
    return { id: m.id, apiKey };
  };

  const insert = (
    m: TestMerchant,
    rows: { n: number; ms: number; status: PaymentStatus }[],
  ) =>
    prisma.payment.createMany({
      data: rows.map((r) => ({
        id: `p_${run}_${String(r.n).padStart(2, "0")}`,
        merchantId: m.id,
        amount: 100n * BigInt(r.n),
        status: r.status,
        createdAt: at(r.ms),
      })),
    });

  const get = (m: TestMerchant, query = "") =>
    request(app.getHttpServer())
      .get(`/payments${query}`)
      .set("Authorization", `Bearer ${m.apiKey}`);

  /** Follows next_cursor until the last page. Returns every page's response body. */
  const walk = async (m: TestMerchant, query: string) => {
    const pages: any[] = [];
    let cursor: string | null = null;
    do {
      // Annotated: otherwise TS infers res from cursor and cursor from res (TS7022).
      const res: { body: any } = await get(
        m,
        `?${query}${cursor ? `&cursor=${cursor}` : ""}`,
      ).expect(200);
      pages.push(res.body);
      cursor = res.body.next_cursor;
    } while (cursor);
    return pages;
  };

  const idsOf = (pages: any[]) => pages.flatMap((p) => p.data.map((x: any) => x.id));

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0);
    prisma = app.get(PrismaService);
    alice = await createMerchant("alice");
    bob = await createMerchant("bob");

    // Alice: rows 3, 4 and 5 share one createdAt, so the order between them rests on the id tie-break.
    await insert(alice, [
      { n: 1, ms: 0, status: PaymentStatus.CAPTURED },
      { n: 2, ms: 1_000, status: PaymentStatus.AUTHORIZED },
      { n: 3, ms: 2_000, status: PaymentStatus.FAILED },
      { n: 4, ms: 2_000, status: PaymentStatus.CAPTURED },
      { n: 5, ms: 2_000, status: PaymentStatus.AUTHORIZED },
      { n: 6, ms: 3_000, status: PaymentStatus.CAPTURED },
      { n: 7, ms: 4_000, status: PaymentStatus.REFUNDED },
    ]);
    await insert(bob, [
      { n: 51, ms: 500, status: PaymentStatus.CAPTURED },
      { n: 52, ms: 2_500, status: PaymentStatus.CAPTURED },
    ]);
  });

  afterAll(async () => {
    await prisma.payment.deleteMany({ where: { merchantId: { in: merchantIds } } });
    await prisma.merchant.deleteMany({ where: { id: { in: merchantIds } } });
    await app.close();
  });

  it("pages through every payment exactly once, in the same order as one big query", async () => {
    const expected = (
      await prisma.payment.findMany({
        where: { merchantId: alice.id },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      })
    ).map((p) => p.id);
    expect(expected).toHaveLength(7);

    const pages = await walk(alice, "limit=2");

    expect(pages.map((p) => p.data.length)).toEqual([2, 2, 2, 1]);
    expect(pages.map((p) => p.has_more)).toEqual([true, true, true, false]);
    expect(pages[3].next_cursor).toBeNull();
    expect(idsOf(pages)).toEqual(expected); // no gaps, no repeats, same order

    // The page boundary after position 4 falls inside the three-way createdAt tie.
    const tieIds = ["03", "04", "05"].map((n) => `p_${run}_${n}`);
    const tiePositions = tieIds.map((id) => expected.indexOf(id)).sort();
    expect(tiePositions).toEqual([2, 3, 4]);
  });

  it("returns one page when everything fits, with no cursor", async () => {
    const res = await get(alice, "?limit=100").expect(200);
    expect(res.body.data).toHaveLength(7);
    expect(res.body.has_more).toBe(false);
    expect(res.body.next_cursor).toBeNull();
  });

  it("filters by status, with pagination", async () => {
    const pages = await walk(alice, "status=CAPTURED&limit=2");
    expect(pages.map((p) => p.data.length)).toEqual([2, 1]);
    const all = pages.flatMap((p) => p.data);
    expect(all).toHaveLength(3);
    expect(all.every((p: any) => p.status === "CAPTURED")).toBe(true);
  });

  it("filters by an inclusive created_at range", async () => {
    const gte = at(1_000).toISOString();
    const lte = at(3_000).toISOString();
    const res = await get(alice, `?created_gte=${gte}&created_lte=${lte}&limit=100`).expect(200);
    expect(res.body.data.map((p: any) => p.amount).sort((a: number, b: number) => a - b)).toEqual([
      200, 300, 400, 500, 600,
    ]);
  });

  it("never returns another merchant's payments, even with a cursor aimed at one", async () => {
    const all = idsOf(await walk(alice, "limit=100"));
    expect(all.some((id) => id.endsWith("_51") || id.endsWith("_52"))).toBe(false);

    // A cursor pointing at Bob's payment only sets a position; the merchant scope still applies.
    const cursor = encodeCursor({ createdAt: at(2_500), id: `p_${run}_52` });
    const res = await get(alice, `?cursor=${cursor}&limit=100`).expect(200);
    // Only Alice's rows older than that position, newest first (ties broken by id).
    expect(res.body.data.map((p: any) => p.amount)).toEqual([500, 400, 300, 200, 100]);
  });

  it("a payment created between two page requests does not shift or repeat the next page", async () => {
    const carol = await createMerchant("carol");
    await insert(carol, [
      { n: 61, ms: 1_000, status: PaymentStatus.CAPTURED },
      { n: 62, ms: 2_000, status: PaymentStatus.CAPTURED },
      { n: 63, ms: 3_000, status: PaymentStatus.CAPTURED },
      { n: 64, ms: 4_000, status: PaymentStatus.CAPTURED },
    ]);

    const first = await get(carol, "?limit=2").expect(200);
    expect(first.body.data.map((p: any) => p.amount)).toEqual([6400, 6300]);

    // A newer payment arrives. With OFFSET paging it would push 6300 onto page two again.
    await insert(carol, [{ n: 65, ms: 9_000, status: PaymentStatus.CAPTURED }]);

    const second = await get(carol, `?limit=2&cursor=${first.body.next_cursor}`).expect(200);
    expect(second.body.data.map((p: any) => p.amount)).toEqual([6200, 6100]);
  });

  it("400 for a malformed cursor and 401 without a key", async () => {
    await get(alice, "?cursor=garbage").expect(400);
    await request(app.getHttpServer()).get("/payments").expect(401);
  });
});