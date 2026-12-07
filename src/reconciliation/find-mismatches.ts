export interface PaymentSnapshot {
  id: string;
  status: string;
  amount: bigint;
  capturedAmount: bigint;
  refundedAmount: bigint;
  bankReference: string | null;
  bank: { outcome: string; amount: bigint; reference: string | null } | null;
  entries: {
    transactionId: string;
    account: string;
    direction: "DEBIT" | "CREDIT";
    amount: bigint;
  }[];
}

const signed = (e: { direction: "DEBIT" | "CREDIT"; amount: bigint }) =>
  e.direction === "DEBIT" ? e.amount : -e.amount;

/** Pure checks of one payment against the bank's record and the ledger. */
export function findMismatches(p: PaymentSnapshot): string[] {
  const problems: string[] = [];

  // CREATED is unfinished, not wrong: the recovery job handles it.
  if (p.status !== "CREATED") {
    if (!p.bank) {
      problems.push("bank has no record");
    } else if (p.status === "FAILED") {
      if (p.bank.outcome === "APPROVED") {
        problems.push("bank approved a payment we marked FAILED");
      }
    } else if (p.bank.outcome !== "APPROVED") {
      problems.push(`status is ${p.status} but bank says ${p.bank.outcome}`);
    } else {
      if (p.bank.amount !== p.amount) {
        problems.push(`amount ${p.amount} but bank has ${p.bank.amount}`);
      }
      if (p.bank.reference !== p.bankReference) {
        problems.push("bank reference differs");
      }
    }
  }

  const held = p.entries
    .filter((e) => e.account === "bank_clearing")
    .reduce((sum, e) => sum + signed(e), 0n);
  const expected = p.capturedAmount - p.refundedAmount;
  if (held !== expected) {
    problems.push(`ledger holds ${held} but payment says ${expected}`);
  }

  const byTransaction = new Map<string, bigint>();
  for (const e of p.entries) {
    byTransaction.set(
      e.transactionId,
      (byTransaction.get(e.transactionId) ?? 0n) + signed(e),
    );
  }
  for (const [transactionId, net] of byTransaction) {
    if (net !== 0n) {
      problems.push(`ledger transaction ${transactionId} is unbalanced`);
    }
  }

  return problems;
}