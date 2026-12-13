import { Controller, Get, Module } from "@nestjs/common";
import { PaymentsModule } from "./payments/payments.module";
import { PrismaModule } from "./prisma/prisma.module";
import { WebhooksModule } from "./webhooks/webhooks.module";
import { RecoveryModule } from "./recovery/recovery.module";
import { IdempotencyCleanupModule } from "./idempotency/idempotency-cleanup.module";

@Controller()
class HealthController {
  @Get("health")
  health() {
    return { status: "ok", service: "paylane" };
  }
}

@Module({
  imports: [
    PrismaModule,
    PaymentsModule,
    WebhooksModule,
    RecoveryModule,
    IdempotencyCleanupModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
