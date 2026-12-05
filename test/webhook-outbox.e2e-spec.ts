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
import { PrismaService } from "../src/prisma/prisma.service";

describe("webhook outbox (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const merchantIds: string[] = [];
  let hooked: string;
  let silent: string;

  const createMerchant = async (webhookUrl: string | null) => {
    const apiKey = generateApiKey();
    const m = await prisma.merchant.create({
      data: {
        name: `e2e-hook-${randomUUID()}`,
        apiKeyHash: hashApiKey(apiKey),
        webhookSecret: generateWebhookSecret(),
        webhookUrl,
      },
    });
    merchantIds.push(m.id);
    return apiKey;
  };

  const send = (apiKey: string, path: string, key: string = randomUUID()) =>
    request(app.getHttpServer())
      .post(path)
      .set("Authorization", `Bearer ${apiKey}`)
      .set("Idempotency-Key", key);

  const create = async (apiKey: string, token = "tok_approve") =>
    (
      await send(apiKey, "/payments").send({
        amount: 10_000,
        payment_method_token: token,
      })
    ).body.id as string;

  const events = async (paymentId: string) =>
    (await prisma.webhookDelivery.findMany({ where: { paymentId } }))
      .map((d) => d.eventType)
      .sort();

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0);
    prisma = app.get(PrismaService);
    hooked = await createMerchant("http://localhost:4000/webhooks");
    silent = await createMerchant(null);
  });

  afterAll(async () => {
    const where = { merchantId: { in: merchantIds } };
    await prisma.webhookDelivery.deleteMany({ where });
    await prisma.ledgerEntry.deleteMany({ where: { payment: where } });
    await prisma.ledgerAccount.deleteMany({
      where: { code: { in: merchantIds.map((id) => `merchant_payable:${id}`) } },
    });
    await prisma.idempotencyKey.deleteMany({ where });
    await prisma.payment.deleteMany({ where });
    await prisma.merchant.deleteMany({ where: { id: { in: merchantIds } } });
    await app.close();
  });

  it("records authorized, captured and refunded", async () => {
    const id = await create(hooked);
    await send(hooked, `/payments/${id}/capture`).expect(200);
    await send(hooked, `/payments/${id}/refunds`).send({ amount: 100 }).expect(200);
    expect(await events(id)).toEqual([
      "payment.authorized",
      "payment.captured",
      "payment.refunded",
    ]);
  });

  it("records failed and voided", async () => {
    const failed = await create(hooked, "tok_decline");
    expect(await events(failed)).toEqual(["payment.failed"]);

    const voided = await create(hooked);
    await send(hooked, `/payments/${voided}/void`).expect(200);
    expect(await events(voided)).toEqual([
      "payment.authorized",
      "payment.voided",
    ]);
  });

  it("adds nothing for replays or rejected requests", async () => {
    const id = await create(hooked);
    const key = randomUUID();
    await send(hooked, `/payments/${id}/capture`, key).expect(200);
    await send(hooked, `/payments/${id}/capture`, key).expect(200);
    await send(hooked, `/payments/${id}/void`).expect(409);
    expect(await events(id)).toEqual([
      "payment.authorized",
      "payment.captured",
    ]);
  });

  it("skips merchants without a webhook URL", async () => {
    expect(await events(await create(silent))).toEqual([]);
  });
});