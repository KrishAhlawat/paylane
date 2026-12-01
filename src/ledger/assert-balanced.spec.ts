import { assertBalanced, LedgerLine } from './assert-balanced';

const line = (
  transactionId: string,
  direction: 'DEBIT' | 'CREDIT',
  amount: bigint,
): LedgerLine => ({ transactionId, direction, amount });

describe('assertBalanced', () => {
  it('passes for a balanced pair', () => {
    expect(() =>
      assertBalanced([line('t1', 'DEBIT', 10000n), line('t1', 'CREDIT', 10000n)]),
    ).not.toThrow();
  });

  it('passes for a split where credits sum to the debit', () => {
    expect(() =>
      assertBalanced([
        line('t1', 'DEBIT', 10000n),
        line('t1', 'CREDIT', 9700n),
        line('t1', 'CREDIT', 300n),
      ]),
    ).not.toThrow();
  });

  it('throws when debits exceed credits', () => {
    expect(() =>
      assertBalanced([line('t1', 'DEBIT', 10000n), line('t1', 'CREDIT', 9999n)]),
    ).toThrow(/unbalanced/);
  });

  it('throws when credits exceed debits', () => {
    expect(() =>
      assertBalanced([line('t1', 'DEBIT', 100n), line('t1', 'CREDIT', 101n)]),
    ).toThrow(/unbalanced/);
  });

  it('throws on an empty list', () => {
    expect(() => assertBalanced([])).toThrow(/no entries/);
  });

  it('throws on zero or negative amounts', () => {
    expect(() => assertBalanced([line('t1', 'DEBIT', 0n)])).toThrow(/positive/);
    expect(() => assertBalanced([line('t1', 'CREDIT', -5n)])).toThrow(/positive/);
  });

  it('checks each transactionId separately', () => {
    expect(() =>
      assertBalanced([
        line('t1', 'DEBIT', 100n),
        line('t1', 'CREDIT', 100n),
        line('t2', 'DEBIT', 50n),
        line('t2', 'CREDIT', 40n),
      ]),
    ).toThrow(/t2/);
  });
});