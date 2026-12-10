import "dotenv/config";
import "reflect-metadata";
import { randomUUID } from "crypto";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import request from "supertest";
import { AppModule } from "../src/app.module";
import {
  generateApiKey,
  generateWebhookSecret,
  hashApiKey,
} from "../src/auth/api-key";
import { FaultInjector, parseFaults } from "../src/faults/fault-injector";
import { PrismaService } from "../src/prisma/prisma.service";
import { reconcile } from "../src/reconciliation/reconcile";
import { RecoveryService } from "../src/recovery/recovery.service";
import { WebhookWorkerService } from "../src/webhooks/webhook-worker.service";

process.env.WEBHOOK_WORKER = "off";
process.env.RECOVERY_WORKER = "off";

describe("failure injection (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let faults: FaultInjector;
  let recovery: RecoveryService;
  let worker: WebhookWorkerService;
  let receiver: Server;
  let merchantId: string;
  let apiKey: string;
  const received: string[] = [];

  const arm = (spec: string) => faults.set(parseFaults(spec));

  const post = (path: string, key: string, body: object = {}) =>
    request(app.getHttpServer())
      .post(path)
      .set("Authorization", `Bearer ${apiKey}`)
      .set("Idempotency-Key", key)
      .send(body);

  const create = (key: string) =>
    post("/payments", key, {
      amount: 10_000,
      payment_method_token: "tok_approve",
    });

  const latest = () =>
    prisma.payment.findFirstOrThrow({
      where: { merchantId },
      orderBy: { createdAt: "desc" },
    });

  const events = (paymentId: string, eventType: string) =>
    prisma.webhookDelivery.findMany({ where: { paymentId, eventType } });

  const ledgerCount = (paymentId: string) =>
    prisma.ledgerEntry.count({ where: { paymentId } });

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push(JSON.parse(body).id);
        res.end();
      });
    });
    await new Promise<void>((r) => receiver.listen(0, r));
    const port = (receiver.address() as AddressInfo).port;

    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0);
    prisma = app.get(PrismaService);
    faults = app.get(FaultInjector);
    recovery = app.get(RecoveryService);
    worker = app.get(WebhookWorkerService);

    apiKey = generateApiKey();
    const merchant = await prisma.merchant.create({
      data: {
        name: `e2e-faults-${randomUUID()}`,
        apiKeyHash: hashApiKey(apiKey),
        webhookSecret: generateWebhookSecret(),
        webhookUrl: `http://127.0.0.1:${port}/hook`,
      },
    });
    merchantId = merchant.id;
  });

  afterEach(() => faults.set([]));

  afterAll(async () => {
    const where = { merchantId };
    const ids = (await prisma.payment.findMany({ where })).map((p) => p.id);
    await prisma.ledgerEntry.deleteMany({ where: { paymentId: { in: ids } } });
    await prisma.bankTransaction.deleteMany({
      where: { paymentId: { in: ids } },
    });
    await prisma.webhookDelivery.deleteMany({ where });
    await prisma.idempotencyKey.deleteMany({ where });
    await prisma.payment.deleteMany({ where });
    await prisma.merchant.delete({ where: { id: merchantId } });
    await app.close();
    await new Promise((r) => receiver.close(r));
  });

  it.each([
    ["bank.request", "FAILED", 504],
    ["bank.response", "AUTHORIZED", 201],
    ["create.commit", "AUTHORIZED", 201],
  ])(
    "a failure at %s is recovered to %s",
    async (point, status, replayStatus) => {
      const key = randomUUID();
      arm(`${point}:error:1`);
      await create(key).expect(500);
      faults.set([]);

      expect((await latest()).status).toBe("CREATED");
      await create(key).expect(409);

      await recovery.runOnce(0);

      expect((await latest()).status).toBe(status);
      await create(key).expect(replayStatus);
    },
  );

  it("a failed capture leaves nothing behind, and the same key can retry", async () => {
    const id = (await create(randomUUID()).expect(201)).body.id;
    const key = randomUUID();

    arm("capture.commit:error:1");
    await post(`/payments/${id}/capture`, key).expect(500);
    faults.set([]);

    expect((await latest()).status).toBe("AUTHORIZED");
    expect(await ledgerCount(id)).toBe(0);
    expect(await events(id, "payment.captured")).toHaveLength(0);

    await post(`/payments/${id}/capture`, key).expect(200);
    expect(await ledgerCount(id)).toBe(2);
    expect(await events(id, "payment.captured")).toHaveLength(1);
  });

  it("a failed refund leaves nothing behind, and the same key can retry", async () => {
    const id = (await create(randomUUID()).expect(201)).body.id;
    await post(`/payments/${id}/capture`, randomUUID()).expect(200);
    const key = randomUUID();
    const refund = () =>
      post(`/payments/${id}/refunds`, key, { amount: 4_000 });

    arm("refund.commit:error:1");
    await refund().expect(500);
    faults.set([]);

    expect(await latest()).toMatchObject({
      status: "CAPTURED",
      refundedAmount: 0n,
    });
    expect(await ledgerCount(id)).toBe(2);

    await refund().expect(200);
    expect((await latest()).refundedAmount).toBe(4_000n);
    expect(await ledgerCount(id)).toBe(4);
  });

  it("a request slower than recovery cannot overwrite its decision", async () => {
    const key = randomUUID();
    arm("bank.request:delay:1:1500");
    const slow = create(key).then((r) => r);
    await new Promise((r) => setTimeout(r, 500));

    await recovery.runOnce(0);

    expect((await slow).status).toBe(409);
    expect((await latest()).status).toBe("FAILED");
    await create(key).expect(504);
  });

  describe("webhooks", () => {
    /** One due event, with every other due row pushed into the future. */
    const dueEvent = async () => {
      await prisma.webhookDelivery.updateMany({
        where: { status: { in: ["PENDING", "RETRYING"] } },
        data: { nextAttemptAt: new Date(Date.now() + 3_600_000) },
      });
      const id = (await create(randomUUID()).expect(201)).body.id;
      const [event] = await events(id, "payment.authorized");
      received.length = 0;
      return event.id;
    };

    const row = (id: string) =>
      prisma.webhookDelivery.findUniqueOrThrow({ where: { id } });

    it("an unreachable merchant is scheduled for retry", async () => {
      const id = await dueEvent();
      arm("webhook.send:error:1");

      await worker.runOnce();

      expect(await row(id)).toMatchObject({
        status: "RETRYING",
        attempts: 1,
        lastError: "injected fault at webhook.send",
      });
      expect(received).toHaveLength(0);
    });

    it("dying after delivery sends the same event id again", async () => {
      const id = await dueEvent();

      arm("webhook.ack:error:1");
      await expect(worker.runOnce()).rejects.toThrow("webhook.ack");
      faults.set([]);
      expect(await row(id)).toMatchObject({ status: "PENDING", attempts: 0 });

      // Stands in for the 60s lease running out.
      await prisma.webhookDelivery.update({
        where: { id },
        data: { nextAttemptAt: new Date(Date.now() - 1_000) },
      });
      await worker.runOnce();

      expect((await row(id)).status).toBe("DELIVERED");
      expect(received).toEqual([id, id]);
    });
  });

  it("leaves the books clean after all of the above", async () => {
    const { mismatches } = await reconcile(prisma, { merchantId });
    expect(mismatches).toEqual([]);
  });
});