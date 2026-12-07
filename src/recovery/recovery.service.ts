import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { Payment } from "@prisma/client";
import { IdempotencyService } from "../idempotency/idempotency.service";
import { MockBankService } from "../mock-bank/mock-bank.service";
import { finalizeAuthorization } from "../payments/finalize-authorization";
import { PrismaService } from "../prisma/prisma.service";

/** Resolves payments left in CREATED by a crash between phases 1 and 3. */
@Injectable()
export class RecoveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RecoveryService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly idempotency: IdempotencyService,
    private readonly bank: MockBankService,
  ) {}

  onModuleInit(): void {
    if (process.env.RECOVERY_WORKER === "off") return;
    const every = Number(process.env.RECOVERY_POLL_MS ?? 30_000);
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.runOnce()
        .catch((e) => this.logger.error(`recovery tick failed: ${e}`))
        .finally(() => (this.running = false));
    }, every);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Only payments older than `stuckAfterMs` are touched, so requests that are
   * still in flight are left alone. Returns how many payments this call resolved.
   */
  async runOnce(
    stuckAfterMs = Number(process.env.RECOVERY_STUCK_AFTER_MS ?? 120_000),
    batchSize = 50,
  ): Promise<number> {
    const stuck = await this.prisma.payment.findMany({
      where: {
        status: "CREATED",
        createdAt: { lte: new Date(Date.now() - stuckAfterMs) },
      },
      orderBy: { createdAt: "asc" },
      take: batchSize,
    });

    let resolved = 0;
    for (const payment of stuck) {
      try {
        if (await this.resolve(payment)) resolved++;
      } catch (e) {
        // One bad payment must not block the ones behind it.
        this.logger.error(`could not recover payment ${payment.id}: ${e}`);
      }
    }
    return resolved;
  }

  private async resolve(payment: Payment): Promise<boolean> {
    // Ask the bank outside any transaction, as in the request path.
    const result = await this.bank.lookupOrCancel(payment.id, payment.amount);

    const response = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.idempotencyKey.findFirst({
        where: {
          merchantId: payment.merchantId,
          paymentId: payment.id,
          responseStatus: null,
        },
      });
      return finalizeAuthorization(tx, this.idempotency, {
        merchantId: payment.merchantId,
        paymentId: payment.id,
        key: locked?.key ?? null,
        result,
      });
    });

    if (response) {
      this.logger.warn(`recovered payment ${payment.id}: ${result.outcome}`);
    }
    return response !== null;
  }
}