# Paylane

[![CI](https://github.com/KrishAhlawat/paylane/actions/workflows/ci.yml/badge.svg)](https://github.com/KrishAhlawat/paylane/actions/workflows/ci.yml)

A payment processing service that handles the full life of a payment (authorize, capture, void, and refund), built around **idempotent writes** and a **balanced double-entry ledger**. Built against a mock bank, so no real money or card data is ever involved.

## Highlights

| Guarantee | Proven by (real-database e2e test) |
|---|---|
| Retries never create a second payment | 25 simultaneous requests with one idempotency key create exactly one |
| A payment is captured only once | 10 simultaneous captures with different keys, one succeeds |
| Capture and void cannot both win | The two are raced against each other repeatedly |
| Every capture balances | One debit and one matching credit per posting |
| The books stay correct under load | 7,410 payments reconciled with 0 mismatches after a load test |

> Learning/portfolio project. Not a licensed payment aggregator. Never send real card numbers to it (the API rejects anything that is not a `tok_...` test token).

**Contents:** [Why](#why-this-exists) · [Lifecycle](#payment-lifecycle) · [Architecture](#architecture) · [Quick start](#quick-start) · [API](#api) · [Design](#design-decisions) · [Roadmap](#roadmap)

## Why this exists

Real gateways (Razorpay, Stripe) hide the hard parts: idempotency, ledger correctness, webhook reliability, reconciliation. Paylane implements those parts from scratch and proves them with tests.

## Payment lifecycle

```mermaid
stateDiagram-v2
    [*] --> CREATED
    CREATED --> AUTHORIZED
    CREATED --> FAILED
    AUTHORIZED --> CAPTURED
    AUTHORIZED --> VOIDED
    AUTHORIZED --> FAILED
    CAPTURED --> PARTIALLY_REFUNDED
    CAPTURED --> REFUNDED
    PARTIALLY_REFUNDED --> PARTIALLY_REFUNDED
    PARTIALLY_REFUNDED --> REFUNDED
```

## Architecture

```mermaid
flowchart TB
    Client([Merchant client])

    subgraph App["Paylane (NestJS, one process)"]
        API["Payments API<br/>auth, validation, idempotency"]
        Bank["Mock bank"]
        Hooks["Webhook worker"]
        Recovery["Recovery job"]
        Cleanup["Key cleanup job"]
    end

    Reconcile["Reconcile script<br/>(npm run reconcile)"]

    subgraph DB["PostgreSQL"]
        Core[("Payments, ledger,<br/>idempotency keys")]
        Outbox[("Webhook outbox")]
        Books[("Bank records")]
    end

    Endpoint([Merchant webhook endpoint])

    Client -->|HTTPS + Idempotency-Key| API
    API -->|"1. claim key, insert CREATED (tx)"| Core
    API -->|"2. authorize (no tx open)"| Bank
    API -->|"3. finalize status, store response (tx)"| Core
    API -->|same tx as status change| Outbox
    Bank --> Books

    Hooks -->|"claim due rows (SKIP LOCKED)"| Outbox
    Hooks -->|signed POST, retries| Endpoint

    Recovery -->|find stuck CREATED, finalize| Core
    Recovery -->|ask what was decided| Bank
    Cleanup -->|delete expired keys| Core

    Reconcile -.->|read only| Core
    Reconcile -.->|read only| Books
```

The numbered arrows are the create flow. Capture, void and refund each run in a single transaction and do not call the bank.

## Scope

**In (MVP)**
- Payment state machine: `CREATED -> AUTHORIZED -> CAPTURED -> (PARTIALLY_)REFUNDED`, plus `VOIDED` and `FAILED`
- Idempotency keys on every write endpoint
- Double-entry ledger (integer minor units, no floats)
- Signed webhooks (HMAC-SHA256) with exponential backoff and a dead-letter state
- Mock bank that approves, declines, or times out on a configurable ratio
- Reconciliation job: ledger vs. mock bank records

**Out (do not build until MVP is done)**
UPI, multi-currency, fraud detection, real card handling, settlement payouts.

## Stack

NestJS, TypeScript, PostgreSQL (Prisma), Jest, Docker, GitHub Actions.

## Quick start

```bash
cp .env.example .env
docker compose up -d          # Postgres (host port 54329)
npm install
npx prisma generate
npx prisma migrate dev
npm run merchant:create -- "My Shop"   # prints an API key once
npm run start:dev             # GET http://localhost:3000/health
```

Postgres is published on host port **54329**, not 5432, so it cannot collide with a Postgres already installed on your machine.

## Run with Docker

```bash
docker build -t paylane .
docker run --rm -p 3000:3000 --env-file .env \
  -e DATABASE_URL="postgresql://USER:PASS@host.docker.internal:54329/paylane" \
  paylane
```

- `host.docker.internal` lets the container reach the Postgres started by `docker compose`. Inside a container, `127.0.0.1` points at the container itself.
- Do not wrap values in quotes in `.env` when using `--env-file`; Docker keeps the quotes as part of the value.
- The container applies pending migrations on startup (`prisma migrate deploy`) and then starts the server.

## Configuration

Copy `.env.example` to `.env`. Main variables:

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `WEBHOOK_POLL_MS` | How often the webhook worker polls for due deliveries, default `2000` |
| `WEBHOOK_WORKER` | Set to `off` to disable the worker (used by tests) |
| `RECOVERY_POLL_MS` | How often the recovery job looks for stuck payments, default `30000` |
| `RECOVERY_STUCK_AFTER_MS` | Age at which a `CREATED` payment counts as stuck, default `120000` |
| `RECOVERY_WORKER` | Set to `off` to disable the recovery job |
| `IDEMPOTENCY_TTL_MS` | How long a finished key replays its response, default `86400000` (24h) |
| `IDEMPOTENCY_CLEANUP_POLL_MS` | How often expired keys are deleted, default `3600000` |
| `IDEMPOTENCY_CLEANUP_WORKER` | Set to `off` to disable the cleanup job |
| `PORT` | HTTP port, defaults to `3000` |
| `MOCK_BANK_*_RATE` | Approve / decline / timeout ratios for tokens that are not one of the fixed test tokens |

See `.env.example` for the exact names and defaults.

## Tests

```bash
npm test            # unit + in-memory HTTP tests, no Docker needed
npm run test:e2e    # against the real database (docker compose up -d first)
```

CI runs the build and unit tests, plus the e2e suite against a Postgres service container, on every push and pull request.

## API

All endpoints except `/health` need `Authorization: Bearer pl_test_...`. Money is an integer in paise: `10000` = Rs 100.00.

| Method | Path | Status |
|---|---|---|
| POST | `/payments` | Done. Requires `Idempotency-Key`. Creates and authorizes via the mock bank. |
| GET | `/payments` | Done. Newest first, cursor pagination, filters. See [List payments](#list-payments). |
| GET | `/payments/:id` | Done. Scoped to the calling merchant. |
| POST | `/payments/:id/capture` | Done. Requires `Idempotency-Key`. Full capture, posts to the ledger. |
| POST | `/payments/:id/void` | Done. Requires `Idempotency-Key`. Only from `AUTHORIZED`. |
| POST | `/payments/:id/refunds` | Done. Requires `Idempotency-Key`. Body: `{"amount": 2500}`. Partial or full. |
| GET | `/health` | Done. No auth. |

### Create a payment

PowerShell:

```powershell
$key  = "pl_test_..."                       # from npm run merchant:create
$idem = [guid]::NewGuid().ToString()

Invoke-RestMethod -Method Post -Uri http://localhost:3000/payments `
  -Headers @{ Authorization = "Bearer $key"; "Idempotency-Key" = $idem } `
  -ContentType "application/json" `
  -Body '{"amount":10000,"payment_method_token":"tok_approve"}'
```

curl:

```bash
curl -X POST http://localhost:3000/payments \
  -H "Authorization: Bearer pl_test_..." \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"amount":10000,"payment_method_token":"tok_approve"}'
```

Send the same request twice with the same idempotency key and you get the same payment back (response header `Idempotent-Replayed: true`) instead of a second charge.

### List payments

Newest first. Only your own payments are returned.

| Query parameter | Meaning |
|---|---|
| `limit` | Page size, 1 to 100, default 20 |
| `cursor` | The `next_cursor` from the previous page |
| `status` | One of `CREATED`, `AUTHORIZED`, `CAPTURED`, `PARTIALLY_REFUNDED`, `REFUNDED`, `VOIDED`, `FAILED` |
| `created_gte`, `created_lte` | Inclusive range, ISO 8601 with a zone, e.g. `2026-12-01T00:00:00Z` |

```bash
curl "http://localhost:3000/payments?status=CAPTURED&limit=2" \
  -H "Authorization: Bearer pl_test_..."
```

```json
{ "object": "list", "data": [ { "...payment..." } ], "has_more": true, "next_cursor": "eyJ0Ijoi..." }
```

Keep sending `cursor=<next_cursor>` until `has_more` is `false`. Treat the cursor as opaque. Unknown query parameters are rejected with `400`, so a typo cannot silently return everything.

### Capture or void a payment

Both act on an `AUTHORIZED` payment and take no body.

```bash
curl -X POST http://localhost:3000/payments/PAYMENT_ID/capture \
  -H "Authorization: Bearer pl_test_..." \
  -H "Idempotency-Key: $(uuidgen)"
```

Replace `/capture` with `/void` to release the authorization instead.

### Mock bank test tokens

| Token | Bank result | HTTP | Payment status |
|---|---|---|---|
| `tok_approve` | approved | 201 | `AUTHORIZED` |
| `tok_decline` | declined (`insufficient_funds`) | 402 | `FAILED` |
| `tok_timeout` | timed out (`bank_timeout`) | 504 | `FAILED` |
| anything else, e.g. `tok_visa_1` | random, by `MOCK_BANK_*_RATE` | varies | varies |

### Errors

| Code | Meaning |
|---|---|
| `400` | Bad body, or missing `Idempotency-Key` |
| `401` | Bad API key |
| `404` | Unknown payment (or one that belongs to another merchant) |
| `409` | Same idempotency key is still being processed, or the payment's status does not allow the action |
| `422` | Same idempotency key reused with a different body |

### Webhooks

Set a merchant's URL when creating it: `npm run merchant:create -- "My Shop" https://example.com/hooks`.

Events: `payment.authorized`, `payment.failed`, `payment.captured`, `payment.voided`, `payment.refunded`.

Each event is written to an outbox table in the same transaction as the status change, then delivered by a background worker.

```json
{ "id": "…", "type": "payment.captured", "created_at": "…", "data": { "...payment..." } }
```

- **At-least-once delivery.** Use `id` to ignore duplicates.
- **Retries** with exponential backoff (30s, 1m, 2m, 4m, 8m) and 5s timeout. After 6 failed attempts the event is marked `DEAD`.
- Any 2xx response counts as delivered.

**Verify the signature** on every request. The header is `Paylane-Signature: t=<unix>,v1=<hex>`, where `v1 = HMAC_SHA256(webhook_secret, t + "." + raw_body)`. Reject old timestamps (5 minutes is reasonable). A reference implementation is `verifyWebhook` in `src/webhooks/sign.ts`.

## Reconciliation

```bash
npm run reconcile
```

Checks every payment against the mock bank's record and the ledger, prints each mismatch and exits with code 1 if there are any. It never changes data.

## Load test

```bash
npm run build && npm start   # terminal 1
npm run load                 # terminal 2
```

Measured on an AMD Ryzen 5 5500U (12 threads), Windows, with the server, load generator and Dockerized Postgres on the same machine. Each create phase runs for 20s, then every created payment is captured once. The mock bank adds 20ms to each create.

| Operation | Connections | req/s | p50 ms | p97.5 ms | p99 ms | Failed |
|---|---|---|---|---|---|---|
| Create | 10 | 99 | 97 | 145 | 155 | 0 |
| Create | 50 | 118 | 416 | 525 | 535 | 0 |
| Create | 100 | 117 | 813 | 1062 | 1083 | 0 |
| Capture | 10 | 129 | 72 | 118 | 127 | 0 |
| Capture | 50 | 137 | 358 | 485 | 522 | 0 |
| Capture | 100 | 128 | 733 | 1043 | 1084 | 0 |

After the run: 500 duplicate requests across 20 idempotency keys created exactly 20 payments, and 7,410 payments reconciled with 0 mismatches.

**What limits it:** throughput levels off while latency grows with concurrency, so extra requests wait in a queue. Raising Prisma's connection pool to 30 made no clear difference, and commits (3.0ms) cost about the same as a plain round trip (2.7ms). Removing three database calls from capture moved it from about 93–111 req/s (three runs) to 128–137 (one run).

## Failure injection

Set `FAULTS` to make chosen points fail or slow down. Format: `point:error:rate` or `point:delay:rate:ms`, comma separated. It is off by default, and the app refuses to start with it when `NODE_ENV=production`.

| Point | What it simulates | Expected result |
|---|---|---|
| `bank.request` | The bank never hears about the payment | Recovery marks it `FAILED` |
| `bank.response` | The bank decides, the answer is lost | Recovery applies the bank's decision |
| `create.commit` | Dies before the create result commits | Same as above |
| `capture.commit`, `refund.commit` | Dies before commit | Full rollback, same key can retry |
| `webhook.send` | Merchant unreachable | Retried with backoff |
| `webhook.ack` | Delivered, but not recorded | Sent again with the same event `id` |

These are exceptions and delays inside a running process, not a killed process.

### Chaos run

PowerShell, two terminals:

```powershell
# terminal 1
$env:FAULTS = "bank.request:error:0.05,bank.response:error:0.05,create.commit:error:0.05,capture.commit:error:0.1"
$env:RECOVERY_POLL_MS = "1000"
$env:RECOVERY_STUCK_AFTER_MS = "3000"
npm run build; npm start

# terminal 2
npm run chaos
```

It creates and captures 500 payments, retrying with the same idempotency key, then checks for duplicates, stuck payments and reconciliation mismatches.

## Design decisions

- **Money is `BigInt` minor units** in the database; the API exposes integers. Floats lose paise.
- **State machine is pure** (`src/payments/payment-state-machine.ts`). Every legal and illegal transition is unit-tested before any database code touches it.
- **Idempotency** (`src/idempotency/`): a unique `(merchantId, key)` row is claimed with `INSERT ... ON CONFLICT DO NOTHING`, inside the same transaction that creates the payment. Exactly one concurrent request wins the claim. The rest either replay the stored response, get `409` while the original is still running, or get `422` if the body differs. A request body is fingerprinted with a canonical JSON hash, so key order does not matter.
- **Key expiry:** a key can be replayed for 24 hours after its response is stored. After that it counts as new, so a late retry creates a second payment, or a second partial refund. Clients must finish retrying inside the window. Keys still in progress never expire.
- **Three-phase create:** (1) one transaction claims the key and inserts the payment as `CREATED`; (2) the bank is called with no transaction held open; (3) one transaction moves `CREATED -> AUTHORIZED/FAILED` with a compare-and-swap on status and stores the response. Failed bank outcomes are stored and replayed too, so retrying with the same key never re-hits the bank. To retry a declined payment, use a new key.
- **Recovery:** if the process dies between phases 1 and 3, the payment stays `CREATED` and retries get `409`. After two minutes a background job asks the bank what it decided, finishes phase 3 and unlocks the key. If the bank never saw the payment, it records that, so a late authorize cannot approve it, and the payment becomes `FAILED` (`bank_never_received`, replayed as `504`).
- **Ledger invariant:** for every `transactionId`, the sum of debits equals the sum of credits, enforced in code and tested.
- **Concurrency:** capture and void lock the payment row (`SELECT ... FOR UPDATE`) so they cannot race. Refunds do the same.
- **Void releases the hold:** it writes no ledger entries, since no money moved. The mock bank is told to release the hold after the void commits, so no transaction is open during the call. If that call fails, a replay with the same idempotency key retries it. Known gap: reconciliation does not yet flag a hold that was never released.
- **Keyset pagination, not OFFSET:** `GET /payments` resumes after the last row of the previous page using `(createdAt, id)` as the position, so a deep page costs the same as the first and a payment created between two requests cannot shift or repeat rows. The `id` breaks ties between payments created in the same millisecond. It is backed by a `(merchantId, createdAt DESC, id DESC)` index, and the page fetches `limit + 1` rows to learn whether another page exists without a count query. The cursor is not signed: it only sets a position, and the merchant scope is always applied, so a forged cursor cannot reach another merchant's rows.
- **Webhook worker:** due rows are claimed with `FOR UPDATE SKIP LOCKED` and leased by moving `nextAttemptAt` forward 60s, then sent outside the transaction. Several workers can run at once without sending a row twice, and a crashed worker's rows become due again.

## Roadmap

| Week | Goal | Done when |
|---|---|---|
| 1 | State machine, schema, idempotent `POST /payments`, mock bank, deploy | Duplicate requests create one payment; app is live on a public URL |
| 2 | Capture, void, refunds, double-entry ledger | Ledger balances after any sequence of operations |
| 3 | Signed webhooks, retries, dead-letter, reconciliation and recovery job | Webhooks survive a flapping merchant endpoint |
| 4 | Load test, failure injection, measured numbers, architecture diagram | Numbers are measured, not guessed |

### Status

- [x] Scaffold, Docker Compose, Prisma schema, first migration
- [x] Payment state machine
- [x] Mock bank with deterministic test tokens
- [x] API-key auth and merchant creation script
- [x] `POST /payments` and `GET /payments/:id` with idempotency
- [x] Unit, in-memory HTTP and real-database e2e tests
- [x] CI: build and unit tests on every push
- [x] Dockerfile and public deployment
- [x] Capture and void
- [x] Refunds
- [x] Ledger (capture and refund postings)
- [x] Webhook outbox
- [x] Signed webhook delivery with retries and dead-letter
- [x] Reconciliation and recovery job
- [x] Load test and numbers
- [x] List payments with cursor pagination and filters
- [x] Failure injection and chaos run
- [x] Idempotency key expiry and background cleanup

## License

MIT