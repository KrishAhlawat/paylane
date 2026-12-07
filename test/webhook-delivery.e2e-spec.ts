import "dotenv/config";
import "reflect-metadata";
import { randomUUID } from "crypto";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "../src/app.module";
import {
  generateWebhookSecret,
  hashApiKey,
  generateApiKey,
} from "../src/auth/api-key";
import { PrismaService } from "../src/prisma/prisma.service";
import { MAX_ATTEMPTS } from "../src/webhooks/backoff";
import { verifyWebhook } from "../src/webhooks/sign";
import { WebhookWorkerService } from "../src/webhooks/webhook-worker.service";

process.env.WEBHOOK_WORKER = "off"; // tests drive the worker by hand

describe("webhook delivery (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let worker: WebhookWorkerService;
  let receiver: Server;
  let url: string;
  const merchantIds: string[] = [];

  // What the fake merchant server does with the next requests.
  let plan: number[] = [];
  const seen: { body: string; signature: string }[] = [];

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({
          body,
          signature: String(req.headers["paylane-signature"]),
        });
        res.statusCode = plan.shift() ?? 200;
        res.end();
      });
    });
    await new Promise<void>((r) => receiver.listen(0, r));
    url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0);
    prisma = app.get(PrismaService);
    worker = app.get(WebhookWorkerService);
  });

  afterAll(async () => {
    const where = { merchantId: { in: merchantIds } };
    await prisma.webhookDelivery.deleteMany({ where });
    await prisma.payment.deleteMany({ where });
    await prisma.merchant.deleteMany({ where: { id: { in: merchantIds } } });
    await app.close();
    await new Promise((r) => receiver.close(r));
  });

  beforeEach(async () => {
    plan = [];
    seen.length = 0;
    // The dev database is shared: postpone other due rows so each test only sees its own.
    await prisma.webhookDelivery.updateMany({
      where: { status: { in: ["PENDING", "RETRYING"] } },
      data: { nextAttemptAt: new Date(Date.now() + 3_600_000) },
    });
  });

  const setup = async () => {
    const secret = generateWebhookSecret();
    const m = await prisma.merchant.create({
      data: {
        name: `e2e-delivery-${randomUUID()}`,
        apiKeyHash: hashApiKey(generateApiKey()),
        webhookSecret: secret,
        webhookUrl: url,
      },
    });
    merchantIds.push(m.id);
    const p = await prisma.payment.create({
      data: { merchantId: m.id, amount: 100n },
    });
    const id = randomUUID();
    await prisma.webhookDelivery.create({
      data: {
        id,
        merchantId: m.id,
        paymentId: p.id,
        eventType: "payment.authorized",
        payload: { id, type: "payment.authorized" },
      },
    });
    return { id, secret };
  };

  const makeDue = (id: string) =>
    prisma.webhookDelivery.update({
      where: { id },
      data: { nextAttemptAt: new Date(Date.now() - 1_000) },
    });

  const row = (id: string) =>
    prisma.webhookDelivery.findUniqueOrThrow({ where: { id } });

  it("delivers with a valid signature", async () => {
    const { id, secret } = await setup();
    await worker.runOnce();
    expect((await row(id)).status).toBe("DELIVERED");
    expect(seen).toHaveLength(1);
    expect(verifyWebhook(secret, seen[0].body, seen[0].signature)).toBe(true);
    expect(JSON.parse(seen[0].body).id).toBe(id);
  });

  it("retries a receiver that fails twice, then succeeds", async () => {
    const { id } = await setup();
    plan = [500, 503];
    await worker.runOnce();
    expect(await row(id)).toMatchObject({
      status: "RETRYING",
      attempts: 1,
      lastError: "HTTP 500",
    });

    await makeDue(id);
    await worker.runOnce();
    expect((await row(id)).status).toBe("RETRYING");

    await makeDue(id);
    await worker.runOnce();
    expect(await row(id)).toMatchObject({
      status: "DELIVERED",
      attempts: 3,
      lastError: null,
    });
  });

  it("does not retry before the backoff has passed", async () => {
    const { id } = await setup();
    plan = [500];
    await worker.runOnce();
    await worker.runOnce(); // not due yet
    expect(seen).toHaveLength(1);
    expect((await row(id)).attempts).toBe(1);
  });

  it("marks a receiver that always fails as DEAD", async () => {
    const { id } = await setup();
    plan = Array(MAX_ATTEMPTS).fill(500);
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await makeDue(id);
      await worker.runOnce();
    }
    expect(await row(id)).toMatchObject({
      status: "DEAD",
      attempts: MAX_ATTEMPTS,
    });

    await makeDue(id);
    await worker.runOnce(); // dead rows are never picked up again
    expect(seen).toHaveLength(MAX_ATTEMPTS);
  });

  it("two workers never send the same row twice", async () => {
    const ids = await Promise.all(Array.from({ length: 6 }, () => setup()));
    await Promise.all([worker.runOnce(100), worker.runOnce(100)]);
    const sent = seen.map((s) => JSON.parse(s.body).id);
    for (const { id } of ids) {
      expect(sent.filter((s) => s === id)).toHaveLength(1);
      expect((await row(id)).status).toBe("DELIVERED");
    }
  });
});
