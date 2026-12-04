import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { assertBalanced, LedgerLine } from "./assert-balanced";
import { ensureAccount } from "./post-capture";

/** Reverses a capture: DEBIT merchant_payable:<merchantId>, CREDIT bank_clearing. */
export async function postRefund(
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
    { ...base, accountId: payable, direction: "DEBIT" },
    { ...base, accountId: bankClearing, direction: "CREDIT" },
  ];
  assertBalanced(lines);
  await tx.ledgerEntry.createMany({ data: lines });
}