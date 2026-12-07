import { Prisma, PrismaClient } from "@prisma/client";
import { findMismatches } from "./find-mismatches";

export interface ReconciliationReport {
  checked: number;
  mismatches: { paymentId: string; problems: string[] }[];
}

/** Read-only: reports differences and never fixes them. */
export async function reconcile(
  prisma: PrismaClient,
  where: Prisma.PaymentWhereInput = {},
  batchSize = 500,
): Promise<ReconciliationReport> {
  const report: ReconciliationReport = { checked: 0, mismatches: [] };
  let cursor: string | undefined;

  for (;;) {
    // One snapshot per batch, so a capture committing mid-read is not a false alarm.
    const { payments, records } = await prisma.$transaction(
      async (tx) => {
        const payments = await tx.payment.findMany({
          where,
          orderBy: { id: "asc" },
          take: batchSize,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          include: { ledgerEntries: { include: { account: true } } },
        });
        const records = await tx.bankTransaction.findMany({
          where: { paymentId: { in: payments.map((p) => p.id) } },
        });
        return { payments, records };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
    if (payments.length === 0) return report;

    const bankById = new Map(records.map((r) => [r.paymentId, r]));
    for (const p of payments) {
      const problems = findMismatches({
        ...p,
        bank: bankById.get(p.id) ?? null,
        entries: p.ledgerEntries.map((e) => ({
          transactionId: e.transactionId,
          account: e.account.code,
          direction: e.direction,
          amount: e.amount,
        })),
      });
      report.checked++;
      if (problems.length > 0) {
        report.mismatches.push({ paymentId: p.id, problems });
      }
    }
    cursor = payments[payments.length - 1].id;
  }
}