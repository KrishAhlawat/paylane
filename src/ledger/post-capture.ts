import { randomUUID } from 'crypto';
import { AccountType, Prisma } from '@prisma/client';
import { assertBalanced, LedgerLine } from './assert-balanced';

/** ON CONFLICT DO NOTHING, so concurrent first-time captures cannot collide on `code`. */
export async function ensureAccount(
  tx: Prisma.TransactionClient,
  code: string,
  type: AccountType,
): Promise<string> {
  await tx.ledgerAccount.createMany({ data: [{ code, type }], skipDuplicates: true });
  const account = await tx.ledgerAccount.findUniqueOrThrow({ where: { code } });
  return account.id;
}

/** DEBIT bank_clearing, CREDIT merchant_payable:<merchantId>, under one transactionId. */
export async function postCapture(
  tx: Prisma.TransactionClient,
  p: { merchantId: string; paymentId: string; amount: bigint },
): Promise<void> {
  const transactionId = randomUUID();
  const bankClearing = await ensureAccount(tx, 'bank_clearing', 'ASSET');
  const payable = await ensureAccount(tx, `merchant_payable:${p.merchantId}`, 'LIABILITY');

  const base = { transactionId, paymentId: p.paymentId, amount: p.amount };
  const lines: (LedgerLine & { accountId: string; paymentId: string })[] = [
    { ...base, accountId: bankClearing, direction: 'DEBIT' },
    { ...base, accountId: payable, direction: 'CREDIT' },
  ];
  assertBalanced(lines);
  await tx.ledgerEntry.createMany({ data: lines });
}