import { Module } from '@nestjs/common';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { MockBankModule } from '../mock-bank/mock-bank.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { FaultsModule } from '../faults/faults.module';

@Module({
  imports: [MockBankModule, FaultsModule],
  controllers: [PaymentsController],
  providers: [PaymentsService, IdempotencyService],
})
export class PaymentsModule {}
