import "dotenv/config";
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { checkBooks } from "./correctness";
import {
  generateApiKey,
  generateWebhookSecret,
  hashApiKey,
} from "../src/auth/api-key";

const BASE_URL = process.env.LOAD_URL ?? "http://127.0.0.1:3000";
const PAYMENTS = Number(process.env.CHAOS_PAYMENTS ?? 500);
const CONCURRENCY = 20;
const GIVE_UP_MS = 60_000;

let retries = 0;

/** Behaves like a careful client: same Idempotency-Key until there is a final answer. */
async function send(apiKey: string, path: string, body?: object) {
  const key = randomUUID();
  const deadline = Date.now() + GIVE_UP_MS;
  for (;;) {
    const res = await fetch(`${BASE_URL}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "idempotency-key": key,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as { id?: string };
    // 500 is an injected fault, 409 means the payment is not resolved yet.
    if (res.status !== 500 && res.status !== 409) {
      return { status: res.status, body: json };
    }
    if (Date.now() > deadline) {
      throw new Error(`${path} still ${res.status} after ${GIVE_UP_MS}ms`);
    }
    retries++;
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const apiKey = generateApiKey();
    const merchant = await prisma.merchant.create({
      data: {
        name: `chaos-${randomUUID()}`,
        apiKeyHash: hashApiKey(apiKey),
        webhookSecret: generateWebhookSecret(),
      },
    });

    let next = 0;
    const counts = { captured: 0, failed: 0 };
    const client = async () => {
      while (next < PAYMENTS) {
        next++;
        const created = await send(apiKey, "/payments", {
          amount: 10_000,
          payment_method_token: "tok_approve",
        });
        if (created.status === 504) {
          counts.failed++;
          continue;
        }
        if (created.status !== 201) {
          throw new Error(`create returned ${created.status}`);
        }
        const captured = await send(
          apiKey,
          `/payments/${created.body.id}/capture`,
        );
        if (captured.status !== 200) {
          throw new Error(`capture returned ${captured.status}`);
        }
        counts.captured++;
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, client));

    const total = await prisma.payment.count({
      where: { merchantId: merchant.id },
    });
    console.log(
      `${PAYMENTS} intended, ${total} created: ${counts.captured} captured, ` +
        `${counts.failed} failed, ${retries} retries`,
    );

    const problems = await checkBooks(prisma, merchant.id);
    const stuck = await prisma.payment.count({
      where: { merchantId: merchant.id, status: "CREATED" },
    });
    if (total !== PAYMENTS) problems.push("duplicate or missing payments");
    if (stuck > 0) problems.push(`${stuck} payments still CREATED`);
    if (retries === 0) problems.push("no faults hit, is FAULTS set?");
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});