import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { PublicPayment } from "../payments/payment.serializer";

export type WebhookEventType =
  | "payment.authorized"
  | "payment.failed"
  | "payment.captured"
  | "payment.voided"
  | "payment.refunded";

/**
 * Transactional outbox: must run in the same transaction as the status change,
 * so an event exists if and only if the change committed.
 */
export async function enqueueWebhook(
  tx: Prisma.TransactionClient,
  p: { merchantId: string; type: WebhookEventType; payment: PublicPayment },
): Promise<void> {
  const merchant = await tx.merchant.findUnique({
    where: { id: p.merchantId },
  });
  if (!merchant?.webhookUrl) return;

  // The row id doubles as the event id, so merchants can ignore duplicates.
  const id = randomUUID();
  const payload = {
    id,
    type: p.type,
    created_at: new Date().toISOString(),
    data: p.payment,
  };

  await tx.webhookDelivery.create({
    data: {
      id,
      merchantId: p.merchantId,
      paymentId: p.payment.id,
      eventType: p.type,
      payload: payload as unknown as Prisma.InputJsonValue,
    },
  });
}