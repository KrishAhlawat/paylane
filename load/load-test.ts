import "dotenv/config";
import { randomUUID } from "crypto";
import { cpus } from "os";
import { PrismaClient } from "@prisma/client";
import autocannon from "autocannon";
import { checkBooks, checkDuplicates } from "./correctness";
import {
  generateApiKey,
  generateWebhookSecret,
  hashApiKey,
} from "../src/auth/api-key";

const BASE_URL = process.env.LOAD_URL ?? "http://127.0.0.1:3000";
const SECONDS = Number(process.env.LOAD_SECONDS ?? 20);
const LEVELS = (process.env.LOAD_CONNECTIONS ?? "10,50,100")
  .split(",")
  .map(Number);

const BODY = JSON.stringify({
  amount: 10_000,
  payment_method_token: "tok_approve",
});

interface Phase {
  phase: string;
  connections: number;
  ok: number;
  failed: number;
  "req/s": number;
  "p50 ms": number;
  "p97.5 ms": number;
  "p99 ms": number;
}

/** Runs one autocannon phase. Every request gets a fresh Idempotency-Key. */
async function run(
  phase: string,
  connections: number,
  limit: { duration: number } | { amount: number },
  apiKey: string,
  path: () => string,
  body?: string,
  onSuccess?: (responseBody: string) => void,
): Promise<Phase> {
  const started = Date.now();
  let lastResponse = started;
  let ok = 0;

  const result = await autocannon({
    url: BASE_URL,
    connections,
    ...limit,
    requests: [
      {
        method: "POST",
        setupRequest: (req) => ({
          ...req,
          path: path(),
          body,
          headers: {
            authorization: `Bearer ${apiKey}`,
            "idempotency-key": randomUUID(),
            ...(body ? { "content-type": "application/json" } : {}),
          },
        }),
        onResponse: (status, responseBody) => {
          lastResponse = Date.now();
          if (status >= 200 && status < 300) {
            ok++;
            onSuccess?.(responseBody);
          }
        },
      },
    ],
  });

  // Timed to the last response: autocannon's own duration rounds short runs up.
  const seconds = Math.max(lastResponse - started, 1) / 1000;
  return {
    phase,
    connections,
    ok,
    failed: result.non2xx + result.errors,
    "req/s": Math.round(ok / seconds),
    "p50 ms": result.latency.p50,
    "p97.5 ms": result.latency.p97_5,
    "p99 ms": result.latency.p99,
  };
}

async function createAndCapture(
  connections: number,
  seconds: number,
  apiKey: string,
): Promise<Phase[]> {
  const ids: string[] = [];
  const create = await run(
    "create",
    connections,
    { duration: seconds },
    apiKey,
    () => "/payments",
    BODY,
    (res) => ids.push(JSON.parse(res).id),
  );
  if (ids.length < connections) {
    throw new Error(
      `only ${ids.length} payments were created, check the server`,
    );
  }

  // Each payment is captured exactly once.
  let next = 0;
  const capture = await run(
    "capture",
    connections,
    { amount: ids.length },
    apiKey,
    () => `/payments/${ids[next++ % ids.length]}/capture`,
  );
  return [create, capture];
}

async function main() {
  const health = await fetch(`${BASE_URL}/health`).catch(() => null);
  if (!health?.ok) {
    throw new Error(
      `no server at ${BASE_URL}. Run: npm run build && npm start`,
    );
  }

  const prisma = new PrismaClient();
  try {
    // A merchant with no webhook URL, so this measures the payment path only.
    const apiKey = generateApiKey();
    const merchant = await prisma.merchant.create({
      data: {
        name: `load-${randomUUID()}`,
        apiKeyHash: hashApiKey(apiKey),
        webhookSecret: generateWebhookSecret(),
      },
    });

    console.log(`${cpus()[0].model.trim()}, ${cpus().length} threads`);
    console.log("warming up...");
    await createAndCapture(10, 5, apiKey);

    const results: Phase[] = [];
    for (const connections of LEVELS) {
      console.log(`running ${connections} connections...`);
      results.push(...(await createAndCapture(connections, SECONDS, apiKey)));
    }
    console.table(results);
    const problems = [
      ...(await checkDuplicates(prisma, BASE_URL, apiKey, merchant.id)),
      ...(await checkBooks(prisma, merchant.id)),
    ];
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
