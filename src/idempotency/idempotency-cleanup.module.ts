import { Module } from "@nestjs/common";
import { IdempotencyCleanupService } from "./idempotency-cleanup.service";

@Module({
  providers: [IdempotencyCleanupService],
  exports: [IdempotencyCleanupService],
})
export class IdempotencyCleanupModule {}