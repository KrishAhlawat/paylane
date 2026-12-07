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
import { reconcile } from "../src/reconciliation/reconcile";

process.env.WEBHOOK_WORKER = "off";
process.env.RECOVERY_WORKER = "off";

describe("reconciliation (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let merchantId: string;
  let apiKey: string;

  const post = (path: string, body: object = {}) =>
    request(app.getHttpServer())
      .post(path)
      .set("Authorization", `Bearer ${apiKey}`)
      .set("Idempotency-Key", randomUUID())
      .send(body);

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0);
    prisma = app.get(PrismaService);

    apiKey = generateApiKey();
    const merchant = await prisma.merchant.create({
      data: {
        name: `e2e-reconcile-${randomUUID()}`,
        apiKeyHash: hashApiKey(apiKey),
        webhookSecret: generateWebhookSecret(),
      },
    });
    merchantId = merchant.id;
  });

  afterAll(async () => {
    const where = { merchantId };
    const ids = (await prisma.payment.findMany({ where })).map((p) => p.id);
    await prisma.bankTransaction.deleteMany({ where: { paymentId: { in: ids } } });
    await prisma.ledgerEntry.deleteMany({ where: { paymentId: { in: ids } } });
    await prisma.ledgerAccount.deleteMany({
      where: { code: `merchant_payable:${merchantId}` },
    });
    await prisma.idempotencyKey.deleteMany({ where });
    await prisma.payment.deleteMany({ where });
    await prisma.merchant.delete({ where: { id: merchantId } });
    await app.close();
  });

  it("is clean after real traffic, then catches tampering", async () => {
    const body = { amount: 10_000, payment_method_token: "tok_approve" };
    const a = (await post("/payments", body).expect(201)).body.id;
    await post(`/payments/${a}/capture`).expect(200);
    await post(`/payments/${a}/refunds`, { amount: 2_500 }).expect(200);
    const b = (await post("/payments", body).expect(201)).body.id;
    await post(`/payments/${b}/void`).expect(200);
    await post("/payments", { ...body, payment_method_token: "tok_decline" }).expect(402);

    // A batch size of 2 also exercises the paging.
    expect(await reconcile(prisma, { merchantId }, 2)).toEqual({
      checked: 3,
      mismatches: [],
    });

    await prisma.bankTransaction.update({
      where: { paymentId: a },
      data: { amount: 9_000n },
    });
    await prisma.ledgerEntry.deleteMany({ where: { paymentId: a } });

    const report = await reconcile(prisma, { merchantId });
    expect(report.mismatches).toEqual([
      {
        paymentId: a,
        problems: [
          "amount 10000 but bank has 9000",
          "ledger holds 0 but payment says 7500",
        ],
      },
    ]);
  });
});