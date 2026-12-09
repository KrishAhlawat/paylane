-- DropIndex
DROP INDEX "Payment_merchantId_createdAt_idx";

-- CreateIndex
CREATE INDEX "Payment_merchantId_createdAt_id_idx" ON "Payment"("merchantId", "createdAt" DESC, "id" DESC);
