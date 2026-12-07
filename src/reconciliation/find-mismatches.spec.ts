import { PaymentSnapshot, findMismatches } from "./find-mismatches";

const captured: PaymentSnapshot = {
  id: "p1",
  status: "CAPTURED",
  amount: 100n,
  capturedAmount: 100n,
  refundedAmount: 0n,
  bankReference: "bank_1",
  bank: { outcome: "APPROVED", amount: 100n, reference: "bank_1" },
  entries: [
    { transactionId: "t1", account: "bank_clearing", direction: "DEBIT", amount: 100n },
    { transactionId: "t1", account: "merchant_payable:m", direction: "CREDIT", amount: 100n },
  ],
};

describe("findMismatches", () => {
  it("accepts a consistent captured payment", () => {
    expect(findMismatches(captured)).toEqual([]);
  });

  it("ignores a missing bank record while the payment is CREATED", () => {
    const created: PaymentSnapshot = {
      ...captured,
      status: "CREATED",
      capturedAmount: 0n,
      bankReference: null,
      bank: null,
      entries: [],
    };
    expect(findMismatches(created)).toEqual([]);
  });

  it("flags an approval we recorded as FAILED", () => {
    const failed = { ...captured, status: "FAILED", capturedAmount: 0n, entries: [] };
    expect(findMismatches(failed)).toEqual([
      "bank approved a payment we marked FAILED",
    ]);
  });

  it("flags a different amount at the bank", () => {
    const bank = { ...captured.bank!, amount: 90n };
    expect(findMismatches({ ...captured, bank })).toEqual([
      "amount 100 but bank has 90",
    ]);
  });

  it("flags a capture with no ledger entries", () => {
    expect(findMismatches({ ...captured, entries: [] })).toEqual([
      "ledger holds 0 but payment says 100",
    ]);
  });

  it("flags an unbalanced ledger transaction", () => {
    expect(
      findMismatches({ ...captured, entries: [captured.entries[0]] }),
    ).toEqual(["ledger transaction t1 is unbalanced"]);
  });
});