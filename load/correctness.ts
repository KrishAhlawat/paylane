import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { reconcile } from "../src/reconciliation/reconcile";

const KEYS = 20;
const COPIES = 25;

/** Sends every request COPIES times at once and counts what actually got created. */
export async function checkDuplicates(
  prisma: PrismaClient,
  baseUrl: string,
  apiKey: string,
  merchantId: string,
): Promise<string[]> {
  const before = await prisma.payment.count({ where: { merchantId } });
  const problems: string[] = [];

  await Promise.all(
    Array.from({ length: KEYS }, async () => {
      const key = randomUUID();
      const responses = await Promise.all(
        Array.from({ length: COPIES }, async () => {
          const res = await fetch(`${baseUrl}/payments`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${apiKey}`,
              "idempotency-key": key,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              amount: 10_000,
              payment_method_token: "tok_approve",
            }),
          });
          return { status: res.status, body: (await res.json()) as { id?: string } };
        }),
      );

      // 201 is the original or a replay, 409 means the original is still running.
      const unexpected = responses.filter((r) => r.status !== 201 && r.status !== 409);
      if (unexpected.length > 0) {
        problems.push(`key ${key}: unexpected status ${unexpected[0].status}`);
      }
      const ids = new Set(responses.filter((r) => r.status === 201).map((r) => r.body.id));
      if (ids.size !== 1) {
        problems.push(`key ${key}: ${ids.size} different payment ids`);
      }
    }),
  );

  const created = (await prisma.payment.count({ where: { merchantId } })) - before;
  if (created !== KEYS) {
    problems.push(`expected ${KEYS} new payments, found ${created}`);
  }
  console.log(`idempotency: ${KEYS * COPIES} requests, ${created} payments`);
  return problems;
}

export async function checkBooks(
  prisma: PrismaClient,
  merchantId: string,
): Promise<string[]> {
  const { checked, mismatches } = await reconcile(prisma, { merchantId });
  const stuck = await prisma.payment.count({
    where: { merchantId, status: "CREATED" },
  });
  console.log(
    `reconciliation: ${checked} payments, ${mismatches.length} mismatched, ${stuck} still CREATED`,
  );
  return mismatches.map((m) => `${m.paymentId}: ${m.problems.join("; ")}`);
}