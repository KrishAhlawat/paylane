-- AlterTable
ALTER TABLE "IdempotencyKey" ADD COLUMN "expiresAt" TIMESTAMP(3);

-- Backfill: finished keys get the default 24h window. Unfinished keys stay NULL.
UPDATE "IdempotencyKey"
SET "expiresAt" = "createdAt" + INTERVAL '24 hours'
WHERE "responseStatus" IS NOT NULL;

-- CreateIndex
CREATE INDEX "IdempotencyKey_expiresAt_idx" ON "IdempotencyKey"("expiresAt");