export type LedgerLine = {
  transactionId: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: bigint;
};

export function assertBalanced(lines: LedgerLine[]): void {
  if (lines.length === 0) throw new Error('ledger transaction has no entries');
  const totals = new Map<string, bigint>();
  for (const l of lines) {
    if (l.amount <= 0n) throw new Error('ledger amounts must be positive');
    const signed = l.direction === 'DEBIT' ? l.amount : -l.amount;
    totals.set(l.transactionId, (totals.get(l.transactionId) ?? 0n) + signed);
  }
  for (const [txId, net] of totals) {
    if (net !== 0n) throw new Error(`transaction ${txId} is unbalanced by ${net}`);
  }
}