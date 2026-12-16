import { PrismaService } from "../prisma/prisma.service";
import { BankOutcome, BankRecord, BankStore } from "./mock-bank.service";

/** Bank records that survive a restart, which is when recovery needs them. */
export class PrismaBankStore implements BankStore {
  constructor(private readonly prisma: PrismaService) {}

  async saveOnce(record: BankRecord): Promise<BankRecord> {
    // ON CONFLICT DO NOTHING: the first decision for a payment wins.
    await this.prisma.bankTransaction.createMany({
      data: [record],
      skipDuplicates: true,
    });
    const row = await this.prisma.bankTransaction.findUniqueOrThrow({
      where: { paymentId: record.paymentId },
    });
    return {
      paymentId: row.paymentId,
      amount: row.amount,
      outcome: row.outcome as BankOutcome,
      reference: row.reference ?? undefined,
      reason: row.reason ?? undefined,
    };
  }
  async release(paymentId: string): Promise<void> {
    await this.prisma.bankTransaction.updateMany({
      where: { paymentId, outcome: "APPROVED", releasedAt: null },
      data: { releasedAt: new Date() },
    });
  }
}
