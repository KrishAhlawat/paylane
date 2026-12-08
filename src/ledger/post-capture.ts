import { randomUUID } from "crypto";
import { AccountType, Prisma } from "@prisma/client";
import { assertBalanced, LedgerLine } from "./assert-balanced";

/**
 * Accounts are created once and then only read. ON CONFLICT DO NOTHING means
 * concurrent first-time postings cannot collide on `code`.
 */
export async function ensureAccount(
  tx: Prisma.TransactionClient,
  code: string,
  type: AccountType,
): Promise<string> {
  const existing = await tx.ledgerAccount.findUnique({ where: { code } });
  if (existing) return existing.id;

  await tx.ledgerAccount.createMany({
    data: [{ code, type }],
    skipDuplicates: true,
  });
  const account = await tx.ledgerAccount.findUniqueOrThrow({ where: { code } });
  return account.id;
}

/** DEBIT bank_clearing, CREDIT merchant_payable:<merchantId>, under one transactionId. */
export async function postCapture(
  tx: Prisma.TransactionClient,
  p: { merchantId: string; paymentId: string; amount: bigint },
): Promise<void> {
  const transactionId = randomUUID();
  const bankClearing = await ensureAccount(tx, "bank_clearing", "ASSET");
  const payable = await ensureAccount(
    tx,
    `merchant_payable:${p.merchantId}`,
    "LIABILITY",
  );

  const base = { transactionId, paymentId: p.paymentId, amount: p.amount };
  const lines: (LedgerLine & { accountId: string; paymentId: string })[] = [
    { ...base, accountId: bankClearing, direction: "DEBIT" },
    { ...base, accountId: payable, direction: "CREDIT" },
  ];
  assertBalanced(lines);
  await tx.ledgerEntry.createMany({ data: lines });
}
