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
import { IdempotencyCleanupService } from "../src/idempotency/idempotency-cleanup.service";
import { PrismaService } from "../src/prisma/prisma.service";

process.env.WEBHOOK_WORKER = "off";
process.env.RECOVERY_WORKER = "off";
process.env.IDEMPOTENCY_CLEANUP_WORKER = "off"; // tests run cleanup by hand

describe("idempotency key expiry (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let cleanup: IdempotencyCleanupService;
  let merchantId: string;
  let apiKey: string;

  const post = (key: string) =>
    request(app.getHttpServer())
      .post("/payments")
      .set("Authorization", `Bearer ${apiKey}`)
      .set("Idempotency-Key", key)
      .send({ amount: 10_000, payment_method_token: "tok_approve" });

  const expire = (key: string) =>
    prisma.idempotencyKey.update({
      where: { merchantId_key: { merchantId, key } },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0);
    prisma = app.get(PrismaService);
    cleanup = app.get(IdempotencyCleanupService);

    apiKey = generateApiKey();
    const merchant = await prisma.merchant.create({
      data: {
        name: `e2e-expiry-${randomUUID()}`,
        apiKeyHash: hashApiKey(apiKey),
        webhookSecret: generateWebhookSecret(),
      },
    });
    merchantId = merchant.id;
  });

  afterAll(async () => {
    const where = { merchantId };
    await prisma.idempotencyKey.deleteMany({ where });
    await prisma.webhookDelivery.deleteMany({ where });
    await prisma.payment.deleteMany({ where });
    await prisma.merchant.delete({ where: { id: merchantId } });
    await app.close();
  });

  it("gives a finished key an expiry in the future", async () => {
    const key = randomUUID();
    await post(key).expect(201);
    const row = await prisma.idempotencyKey.findUniqueOrThrow({
      where: { merchantId_key: { merchantId, key } },
    });
    expect(row.expiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("lets exactly one of many concurrent requests reclaim an expired key", async () => {
    const key = randomUUID();
    const first = await post(key).expect(201);
    await expire(key);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => post(key)),
    );

    const fresh = responses.filter(
      (r) => r.status === 201 && !r.headers["idempotent-replayed"],
    );
    expect(fresh).toHaveLength(1);
    expect(fresh[0].body.id).not.toBe(first.body.id);
    for (const r of responses) expect([201, 409]).toContain(r.status);
  });

  it("deletes expired keys only, never unfinished ones", async () => {
    const expired = randomUUID();
    const live = randomUUID();
    const unfinished = randomUUID();
    await post(expired).expect(201);
    await post(live).expect(201);
    await expire(expired);
    await prisma.idempotencyKey.create({
      data: {
        merchantId,
        key: unfinished,
        requestHash: "x",
        createdAt: new Date(0),
      },
    });

    await cleanup.runOnce(); // default batch size: a local DB may hold many old keys

    const left = await prisma.idempotencyKey.findMany({
      where: { merchantId, key: { in: [expired, live, unfinished] } },
    });
    expect(left.map((k) => k.key).sort()).toEqual([live, unfinished].sort());
  });
});