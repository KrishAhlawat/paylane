import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { idempotencyTtlMs } from "./expiry";

/** Deletes expired idempotency keys so the table does not grow forever. */
@Injectable()
export class IdempotencyCleanupService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(IdempotencyCleanupService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit(): void {
    idempotencyTtlMs(); // fail at startup, not on the first write
    if (process.env.IDEMPOTENCY_CLEANUP_WORKER === "off") return;
    const every = Number(process.env.IDEMPOTENCY_CLEANUP_POLL_MS ?? 3_600_000);
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.runOnce()
        .catch((e) => this.logger.error(`cleanup tick failed: ${e}`))
        .finally(() => (this.running = false));
    }, every);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Deletes in small batches to keep transactions short. Returns rows deleted. */
  async runOnce(batchSize = 500): Promise<number> {
    const now = new Date();
    let total = 0;
    for (;;) {
      const expired = await this.prisma.idempotencyKey.findMany({
        where: { expiresAt: { lte: now } },
        select: { id: true },
        take: batchSize,
      });
      if (expired.length === 0) break;

      const { count } = await this.prisma.idempotencyKey.deleteMany({
        where: { id: { in: expired.map((k) => k.id) } },
      });
      total += count;
      if (expired.length < batchSize) break;
    }
    if (total > 0) this.logger.log(`deleted ${total} expired idempotency keys`);
    return total;
  }
}