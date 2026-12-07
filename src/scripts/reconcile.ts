import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { reconcile } from "../reconciliation/reconcile";

/** Exits with code 1 when anything does not match, so a scheduler can alert on it. */
async function main() {
  const prisma = new PrismaClient();
  try {
    const { checked, mismatches } = await reconcile(prisma);
    for (const m of mismatches) {
      console.log(`${m.paymentId}: ${m.problems.join("; ")}`);
    }
    console.log(`checked ${checked} payments, ${mismatches.length} mismatched`);
    if (mismatches.length > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});