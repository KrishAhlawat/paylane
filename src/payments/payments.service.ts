import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { Merchant, Prisma } from "@prisma/client";
import { IdempotencyService } from "../idempotency/idempotency.service";
import { BankOutcome, MockBankService } from "../mock-bank/mock-bank.service";
import { PrismaService } from "../prisma/prisma.service";
import { CreatePaymentInput } from "./create-payment.schema";
import { PublicPayment, toPublicPayment } from "./payment.serializer";
import { postCapture } from "../ledger/post-capture";
import { postRefund } from "../ledger/post-refund";
import { enqueueWebhook } from "../webhooks/enqueue-webhook";
import {
  PaymentStatus,
  assertTransition,
  canTransition,
  statusAfterRefund,
} from "./payment-state-machine";

export interface CreatePaymentCommand {
  merchant: Merchant;
  idempotencyKey: string;
  requestHash: string;
  input: CreatePaymentInput;
}

export interface CapturePaymentCommand {
  merchantId: string;
  paymentId: string;
  idempotencyKey: string;
  requestHash: string;
}

export type VoidPaymentCommand = CapturePaymentCommand;

export type RefundPaymentCommand = CapturePaymentCommand & { amount: number };

export interface PaymentResponse {
  status: number;
  body: unknown;
  /** True when this response was replayed from a previous request with the same key. */
  replayed: boolean;
}

/** HTTP status stored for each bank outcome. Replays return the same status. */
const HTTP_STATUS_BY_OUTCOME: Record<BankOutcome, number> = {
  APPROVED: 201,
  DECLINED: 402,
  TIMEOUT: 504,
  NEVER_RECEIVED: 504,
};

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly bank: MockBankService,
  ) {}

  /**
   * Three phases, so a slow bank call never holds a DB transaction open:
   *
   *  1. TX: claim the idempotency key and insert the payment as CREATED (atomic).
   *  2. Call the (mock) bank, outside any transaction.
   *  3. TX: move CREATED -> AUTHORIZED/FAILED with a compare-and-swap on status,
   *         and store the response against the key.
   *
   * If the process dies between phases 1 and 3, the payment stays CREATED and the key
   * stays locked (retries get 409). A recovery/reconciliation job (week 3) resolves those.
   */
  async create(cmd: CreatePaymentCommand): Promise<PaymentResponse> {
    const { merchant, idempotencyKey: key, requestHash, input } = cmd;

    // Phase 1
    const created = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const claimed = await this.idempotency.claim(tx, {
          merchantId: merchant.id,
          key,
          requestHash,
        });
        if (!claimed) return null;

        const payment = await tx.payment.create({
          data: {
            merchantId: merchant.id,
            amount: BigInt(input.amount),
            currency: input.currency,
            status: PaymentStatus.CREATED,
            metadata: input.metadata ?? undefined,
          },
        });
        await this.idempotency.attachPayment(tx, {
          merchantId: merchant.id,
          key,
          paymentId: payment.id,
        });
        return payment;
      },
    );

    if (!created) {
      const stored = await this.idempotency.resolveExisting({
        merchantId: merchant.id,
        key,
        requestHash,
      });
      return { ...stored, replayed: true };
    }

    try {
      // Phase 2
      const bankResult = await this.bank.authorize({
        paymentId: created.id,
        amount: created.amount,
        currency: created.currency,
        token: input.payment_method_token,
      });

      const next =
        bankResult.outcome === "APPROVED"
          ? PaymentStatus.AUTHORIZED
          : PaymentStatus.FAILED;
      assertTransition(PaymentStatus.CREATED, next);
      const httpStatus = HTTP_STATUS_BY_OUTCOME[bankResult.outcome];

      // Phase 3
      return await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          const moved = await tx.payment.updateMany({
            where: { id: created.id, status: PaymentStatus.CREATED },
            data: {
              status: next,
              bankReference: bankResult.reference ?? null,
              failureReason: bankResult.reason ?? null,
            },
          });
          if (moved.count !== 1) {
            throw new ConflictException("Payment state changed concurrently");
          }

          const payment = await tx.payment.findUniqueOrThrow({
            where: { id: created.id },
          });
          const body = toPublicPayment(payment);
          await enqueueWebhook(tx, {
            merchantId: merchant.id,
            type:
              next === PaymentStatus.AUTHORIZED
                ? "payment.authorized"
                : "payment.failed",
            payment: body,
          });
          await this.idempotency.complete(tx, {
            merchantId: merchant.id,
            key,
            response: { status: httpStatus, body },
          });
          return { status: httpStatus, body, replayed: false };
        },
      );
    } catch (err) {
      this.logger.error(
        `Payment ${created.id} left in CREATED with idempotency key "${key}" locked: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      throw err;
    }
  }

  /** Full capture. */
  capture(cmd: CapturePaymentCommand): Promise<PaymentResponse> {
    return this.runIdempotent(cmd, (tx) =>
      this.captureInTx(tx, cmd.merchantId, cmd.paymentId),
    );
  }

  private async captureInTx(
    tx: Prisma.TransactionClient,
    merchantId: string,
    id: string,
  ): Promise<PublicPayment> {
    // Row lock: concurrent captures of one payment take turns.
    await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id} AND "merchantId" = ${merchantId} FOR UPDATE`;

    // Read after the lock, so a capture that just committed is visible.
    const payment = await tx.payment.findFirst({ where: { id, merchantId } });
    if (!payment) throw new NotFoundException("Payment not found");
    if (!canTransition(payment.status, PaymentStatus.CAPTURED)) {
      throw new ConflictException(
        `Cannot capture a payment in status ${payment.status}`,
      );
    }

    const captured = await tx.payment.update({
      where: { id },
      data: { status: PaymentStatus.CAPTURED, capturedAmount: payment.amount },
    });
    await postCapture(tx, {
      merchantId,
      paymentId: id,
      amount: payment.amount,
    });
    const body = toPublicPayment(captured);
    await enqueueWebhook(tx, {
      merchantId,
      type: "payment.captured",
      payment: body,
    });
    return body;
  }

  /** Runs an action once per idempotency key. A rejected action rolls back the claim too. */
  private async runIdempotent(
    cmd: CapturePaymentCommand,
    action: (tx: Prisma.TransactionClient) => Promise<PublicPayment>,
  ): Promise<PaymentResponse> {
    const { merchantId, paymentId, idempotencyKey: key, requestHash } = cmd;

    const result = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const claimed = await this.idempotency.claim(tx, {
          merchantId,
          key,
          requestHash,
        });
        if (!claimed) return null;

        const body = await action(tx);
        await this.idempotency.attachPayment(tx, {
          merchantId,
          key,
          paymentId,
        });
        await this.idempotency.complete(tx, {
          merchantId,
          key,
          response: { status: 200, body },
        });
        return { status: 200, body, replayed: false };
      },
    );
    if (result) return result;

    const stored = await this.idempotency.resolveExisting({
      merchantId,
      key,
      requestHash,
    });
    return { ...stored, replayed: true };
  }

  /** Releases an authorization. No money moved, so no ledger entries. */
  void(cmd: VoidPaymentCommand): Promise<PaymentResponse> {
    return this.runIdempotent(cmd, (tx) =>
      this.voidInTx(tx, cmd.merchantId, cmd.paymentId),
    );
  }

  private async voidInTx(
    tx: Prisma.TransactionClient,
    merchantId: string,
    id: string,
  ): Promise<PublicPayment> {
    // Same row lock as capture, so capture and void cannot both win.
    await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id} AND "merchantId" = ${merchantId} FOR UPDATE`;

    const payment = await tx.payment.findFirst({ where: { id, merchantId } });
    if (!payment) throw new NotFoundException("Payment not found");
    if (!canTransition(payment.status, PaymentStatus.VOIDED)) {
      throw new ConflictException(
        `Cannot void a payment in status ${payment.status}`,
      );
    }

    const voided = await tx.payment.update({
      where: { id },
      data: { status: PaymentStatus.VOIDED },
    });
    const body = toPublicPayment(voided);
    await enqueueWebhook(tx, {
      merchantId,
      type: "payment.voided",
      payment: body,
    });
    return body;
  }

  /** Partial or full refund of a captured payment. */
  refund(cmd: RefundPaymentCommand): Promise<PaymentResponse> {
    return this.runIdempotent(cmd, (tx) =>
      this.refundInTx(tx, cmd.merchantId, cmd.paymentId, BigInt(cmd.amount)),
    );
  }

  private async refundInTx(
    tx: Prisma.TransactionClient,
    merchantId: string,
    id: string,
    amount: bigint,
  ): Promise<PublicPayment> {
    // Row lock: concurrent refunds take turns, so they cannot over-refund.
    await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id} AND "merchantId" = ${merchantId} FOR UPDATE`;

    const payment = await tx.payment.findFirst({ where: { id, merchantId } });
    if (!payment) throw new NotFoundException("Payment not found");
    if (!canTransition(payment.status, PaymentStatus.REFUNDED)) {
      throw new ConflictException(
        `Cannot refund a payment in status ${payment.status}`,
      );
    }
    if (amount > payment.capturedAmount - payment.refundedAmount) {
      throw new UnprocessableEntityException(
        "Refund exceeds the remaining captured amount",
      );
    }

    const refunded = await tx.payment.update({
      where: { id },
      data: {
        status: statusAfterRefund(
          payment.status,
          payment.capturedAmount,
          payment.refundedAmount,
          amount,
        ),
        refundedAmount: payment.refundedAmount + amount,
      },
    });
    await postRefund(tx, { merchantId, paymentId: id, amount });
    const body = toPublicPayment(refunded);
    await enqueueWebhook(tx, {
      merchantId,
      type: "payment.refunded",
      payment: body,
    });
    return body;
  }

  async get(merchantId: string, id: string): Promise<PublicPayment> {
    const payment = await this.prisma.payment.findFirst({
      where: { id, merchantId },
    });
    if (!payment) {
      throw new NotFoundException("Payment not found");
    }
    return toPublicPayment(payment);
  }
}
