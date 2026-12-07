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
import { MockBankService } from "../src/mock-bank/mock-bank.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { RecoveryService } from "../src/recovery/recovery.service";

process.env.WEBHOOK_WORKER = "off";
process.env.RECOVERY_WORKER = "off"; // tests drive recovery by hand

describe("recovery (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let recovery: RecoveryService;
  let bank: MockBankService;
  let merchantId: string;
  let apiKey: string;

  const body = { amount: 10_000, payment_method_token: "tok_approve" };

  const post = (key: string) =>
    request(app.getHttpServer())
      .post("/payments")
      .set("Authorization", `Bearer ${apiKey}`)
      .set("Idempotency-Key", key)
      .send(body);

  const latest = () =>
    prisma.payment.findFirstOrThrow({
      where: { merchantId },
      orderBy: { createdAt: "desc" },
    });

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0);
    prisma = app.get(PrismaService);
    recovery = app.get(RecoveryService);
    bank = app.get(MockBankService);

    apiKey = generateApiKey();
    const merchant = await prisma.merchant.create({
      data: {
        name: `e2e-recovery-${randomUUID()}`,
        apiKeyHash: hashApiKey(apiKey),
        webhookSecret: generateWebhookSecret(),
        webhookUrl: "http://127.0.0.1:9/hook", // never called: the worker is off
      },
    });
    merchantId = merchant.id;
  });

  afterAll(async () => {
    const where = { merchantId };
    const payments = await prisma.payment.findMany({ where });
    await prisma.bankTransaction.deleteMany({
      where: { paymentId: { in: payments.map((p) => p.id) } },
    });
    await prisma.webhookDelivery.deleteMany({ where });
    await prisma.idempotencyKey.deleteMany({ where });
    await prisma.payment.deleteMany({ where });
    await prisma.merchant.delete({ where: { id: merchantId } });
    await app.close();
  });

  afterEach(() => jest.restoreAllMocks());

  /** The bank answers, then the request dies before saving the answer. */
  const crashAfterBank = async (key: string) => {
    const real = MockBankService.prototype.authorize;
    jest
      .spyOn(MockBankService.prototype, "authorize")
      .mockImplementationOnce(async function (this: MockBankService, req) {
        await real.call(this, req);
        throw new Error("crash after the bank call");
      });
    await post(key).expect(500);
  };

  /** The request dies before the bank hears about the payment. */
  const crashBeforeBank = async (key: string) => {
    jest
      .spyOn(MockBankService.prototype, "authorize")
      .mockRejectedValueOnce(new Error("crash before the bank call"));
    await post(key).expect(500);
  };

  it("authorizes a payment the bank had approved, and unlocks its key", async () => {
    const key = randomUUID();
    await crashAfterBank(key);
    await post(key).expect(409);

    await recovery.runOnce(0);

    const payment = await latest();
    expect(payment.status).toBe("AUTHORIZED");
    expect(payment.bankReference).toMatch(/^bank_/);

    const replay = await post(key).expect(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body.id).toBe(payment.id);

    const events = await prisma.webhookDelivery.findMany({
      where: { paymentId: payment.id },
    });
    expect(events.map((e) => e.eventType)).toEqual(["payment.authorized"]);
  });

  it("fails a payment the bank never received, and blocks a late approval", async () => {
    const key = randomUUID();
    await crashBeforeBank(key);

    await recovery.runOnce(0);

    const payment = await latest();
    expect(payment).toMatchObject({
      status: "FAILED",
      failureReason: "bank_never_received",
    });
    await post(key).expect(504);

    const late = await bank.authorize({
      paymentId: payment.id,
      amount: payment.amount,
      currency: payment.currency,
      token: "tok_approve",
    });
    expect(late.outcome).toBe("NEVER_RECEIVED");
  });

  it("leaves recent payments alone", async () => {
    const key = randomUUID();
    await crashAfterBank(key);

    await recovery.runOnce(60_000);

    expect((await latest()).status).toBe("CREATED");
    await post(key).expect(409);
    await recovery.runOnce(0); // tidy up
  });

  it("two recovery runs resolve a payment once", async () => {
    await crashAfterBank(randomUUID());
    const payment = await latest();

    await Promise.all([recovery.runOnce(0), recovery.runOnce(0)]);

    expect(
      await prisma.webhookDelivery.count({ where: { paymentId: payment.id } }),
    ).toBe(1);
  });
});