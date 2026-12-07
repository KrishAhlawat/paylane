import { Module } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MockBankService } from './mock-bank.service';
import { PrismaBankStore } from './prisma-bank-store';

@Module({
  providers: [
    {
      provide: MockBankService,
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) =>
        new MockBankService({}, new PrismaBankStore(prisma)),
    },
  ],
  exports: [MockBankService],
})
export class MockBankModule {}