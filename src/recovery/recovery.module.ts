import { Module } from "@nestjs/common";
import { IdempotencyService } from "../idempotency/idempotency.service";
import { MockBankModule } from "../mock-bank/mock-bank.module";
import { RecoveryService } from "./recovery.service";

@Module({
  imports: [MockBankModule],
  providers: [RecoveryService, IdempotencyService],
  exports: [RecoveryService],
})
export class RecoveryModule {}