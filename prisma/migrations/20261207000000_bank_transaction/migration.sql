-- CreateTable
CREATE TABLE "BankTransaction" (
    "paymentId" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "reference" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BankTransaction_pkey" PRIMARY KEY ("paymentId")
);

-- Backfill: give payments that already finished a matching bank record,
-- so reconciliation does not report all of the old data as mismatched.
INSERT INTO "BankTransaction" ("paymentId", "outcome", "amount", "reference", "reason", "createdAt")
SELECT "id",
       CASE
         WHEN "status" <> 'FAILED' THEN 'APPROVED'
         WHEN "failureReason" = 'bank_timeout' THEN 'TIMEOUT'
         ELSE 'DECLINED'
       END,
       "amount", "bankReference", "failureReason", "createdAt"
FROM "Payment"
WHERE "status" <> 'CREATED';