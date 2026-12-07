import { Prisma } from "@prisma/client";
import {
  IdempotencyService,
  StoredResponse,
} from "../idempotency/idempotency.service";
import { BankAuthResult, BankOutcome } from "../mock-bank/mock-bank.service";
import { enqueueWebhook } from "../webhooks/enqueue-webhook";
import { PaymentStatus, assertTransition } from "./payment-state-machine";
import { toPublicPayment } from "./payment.serializer";

/** HTTP status stored for each bank outcome. Replays return the same status. */
const HTTP_STATUS_BY_OUTCOME: Record<BankOutcome, number> = {
  APPROVED: 201,
  DECLINED: 402,
  TIMEOUT: 504,
  NEVER_RECEIVED: 504,
};

/**
 * Phase 3 of payment creation, shared by the request path and the recovery job:
 * moves CREATED -> AUTHORIZED/FAILED, queues the webhook and stores the response.
 * Returns null, having written nothing, if the payment already left CREATED.
 */
export async function finalizeAuthorization(
  tx: Prisma.TransactionClient,
  idempotency: IdempotencyService,
  p: {
    merchantId: string;
    paymentId: string;
    key: string | null;
    result: BankAuthResult;
  },
): Promise<StoredResponse | null> {
  const next =
    p.result.outcome === "APPROVED"
      ? PaymentStatus.AUTHORIZED
      : PaymentStatus.FAILED;
  assertTransition(PaymentStatus.CREATED, next);

  // Compare-and-swap: only one caller can move the payment out of CREATED.
  const moved = await tx.payment.updateMany({
    where: { id: p.paymentId, status: PaymentStatus.CREATED },
    data: {
      status: next,
      bankReference: p.result.reference ?? null,
      failureReason: p.result.reason ?? null,
    },
  });
  if (moved.count !== 1) return null;

  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: p.paymentId },
  });
  const body = toPublicPayment(payment);
  await enqueueWebhook(tx, {
    merchantId: p.merchantId,
    type:
      next === PaymentStatus.AUTHORIZED
        ? "payment.authorized"
        : "payment.failed",
    payment: body,
  });

  const response = { status: HTTP_STATUS_BY_OUTCOME[p.result.outcome], body };
  if (p.key !== null) {
    await idempotency.complete(tx, {
      merchantId: p.merchantId,
      key: p.key,
      response,
    });
  }
  return response;
}