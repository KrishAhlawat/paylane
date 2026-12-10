import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { MAX_ATTEMPTS, backoffMs } from "./backoff";
import { signWebhook } from "./sign";
import { FaultInjector } from "../faults/fault-injector";

const LEASE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 5_000;

interface Claimed {
  id: string;
  merchantId: string;
  payload: unknown;
  attempts: number;
}

@Injectable()
export class WebhookWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookWorkerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly faults: FaultInjector,
  ) {}

  onModuleInit(): void {
    if (process.env.WEBHOOK_WORKER === "off") return;
    const every = Number(process.env.WEBHOOK_POLL_MS ?? 2_000);
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.runOnce()
        .catch((e) => this.logger.error(`worker tick failed: ${e}`))
        .finally(() => (this.running = false));
    }, every);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Claims and delivers one batch. Returns how many rows were attempted. */
  async runOnce(batchSize = 10): Promise<number> {
    const rows = await this.claim(batchSize);
    await Promise.all(rows.map((r) => this.deliver(r)));
    return rows.length;
  }

  private claim(limit: number): Promise<Claimed[]> {
    return this.prisma.$transaction(async (tx) => {
      const due = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "WebhookDelivery"
        WHERE "status" IN ('PENDING', 'RETRYING') AND "nextAttemptAt" <= now()
        ORDER BY "nextAttemptAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED`;
      if (due.length === 0) return [];

      const ids = due.map((d) => d.id);
      await tx.webhookDelivery.updateMany({
        where: { id: { in: ids } },
        data: { nextAttemptAt: new Date(Date.now() + LEASE_MS) },
      });
      return tx.webhookDelivery.findMany({
        where: { id: { in: ids } },
        select: { id: true, merchantId: true, payload: true, attempts: true },
      });
    });
  }

  private async deliver(row: Claimed): Promise<void> {
    const merchant = await this.prisma.merchant.findUnique({
      where: { id: row.merchantId },
    });
    let error: string | null = null;

    if (!merchant?.webhookUrl) {
      error = "merchant has no webhook URL";
    } else {
      const body = JSON.stringify(row.payload);
      try {
        await this.faults.hit("webhook.send");
        const res = await fetch(merchant.webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Paylane-Signature": signWebhook(merchant.webhookSecret, body),
          },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
    }

    const attempts = row.attempts + 1;
    if (error === null) {
      await this.faults.hit("webhook.ack");
      await this.prisma.webhookDelivery.update({
        where: { id: row.id },
        data: { status: "DELIVERED", attempts, lastError: null },
      });
    } else if (attempts >= MAX_ATTEMPTS) {
      this.logger.warn(`webhook ${row.id} is dead: ${error}`);
      await this.prisma.webhookDelivery.update({
        where: { id: row.id },
        data: { status: "DEAD", attempts, lastError: error },
      });
    } else {
      await this.prisma.webhookDelivery.update({
        where: { id: row.id },
        data: {
          status: "RETRYING",
          attempts,
          lastError: error,
          nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
        },
      });
    }
  }
}
