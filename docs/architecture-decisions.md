# Architecture Decisions — EFIQ Sync Billing

Status values: **ACCEPTED** (fixed by the brief or the docs), **PROPOSED** (awaiting approval), **OPEN** (needs a business or legal decision; see the Blockers list).

## Fixed (from the brief and the company documents)

| ADR | Decision | Status |
|---|---|---|
| ADR-01 | Modular monolith: one repo and one Docker image, run as two processes (API, worker). No microservices, Kafka, per-integration DBs or per-integration queues. | ACCEPTED |
| ADR-02 | Node 22 + TypeScript (strict) + Express 5, Prisma + PostgreSQL, Redis + BullMQ, Zod, Pino, Sentry, Puppeteer, S3 ap-south-1. | ACCEPTED |
| ADR-03 | PostgreSQL is the only source of truth, including the invoice counter. Redis is execution infrastructure only: queues, nonces, rate limits and sessions. | ACCEPTED |
| ADR-04 | Transactional outbox: the event and outbox row are written in one commit, then the API returns 202. A dispatcher claims rows with `FOR UPDATE SKIP LOCKED` plus a lease. The BullMQ jobId is stable (event or outbox id). | ACCEPTED |
| ADR-05 | Numbering uses the series row lock (`FOR UPDATE`), skips reservations, enforces `UNIQUE(series_id, seq)`, and rejects overlapping reservations with a gist EXCLUDE constraint (requires the `btree_gist` extension; written as raw SQL in the migration). | ACCEPTED |
| ADR-06 | Integration auth is key ID + HMAC-SHA256 over the canonical string in REQ-INT-06. Verification uses raw request bytes, `crypto.timingSafeEqual`, a ±300 s timestamp window, and a Redis nonce (`SET NX` with TTL ≥ 600 s). It **fails closed** (503) if Redis is unavailable. | ACCEPTED |
| ADR-07 | The API never calls PDF, S3 or callbacks inline. Invoice, PDF and callback run as separate BullMQ queues and processors, each idempotent. | ACCEPTED |

## Proposed (engineering choices, approval requested)

| ADR | Decision | Rationale |
|---|---|---|
| ADR-10 | **Money as integer paise (`BigInt`/`bigint` columns)**. Decimal strings are parsed with a strict regex, and quantity is a scaled integer. No float anywhere. | Exact arithmetic with no extra dependency. Prisma `Decimal` is the alternative. |
| ADR-11 | **Prisma 7 with driver adapter (`@prisma/adapter-pg` + `pg`)**, `prisma.config.ts`, and the CLI pinned to the same version as `@prisma/client` (7.10.1). Remove the stray `prisma@8.0.0-rc.36`. | The installed CLI is a release candidate that doesn't match the client. The Prisma 7 adapter requirement is to be confirmed against current Prisma docs in Stage 2. |
| ADR-12 | **Critical SQL in `$queryRaw`/`$executeRaw` inside `prisma.$transaction`**: series lock, reservation skip, outbox claim. Prisma models handle everything else. | Prisma has no `FOR UPDATE` / `SKIP LOCKED` API. |
| ADR-13 | **Compiled output**: run `tsc` to `dist/` with the `src/` tree preserved, so start commands become `node dist/api/server.js` and `node dist/worker/worker.js`. Update `railway.*.json` to match. | The infra doc's `dist/server.js` doesn't match the existing `src/api/server.ts` layout (C-01). |
| ADR-14 | **Integration secrets** are encrypted with AES-256-GCM using `INTEGRATION_SECRET_KEY` (32-byte key, with a key-version prefix for future rotation). HMAC needs the plaintext secret at verify time, so hashing isn't possible. | Follows infra (C-03). KMS is a later option. |
| ADR-15 | **Admin passwords** hashed with `node:crypto` scrypt (N=2^17, r=8, p=1) with per-user salt. Sessions via `express-session` + `connect-redis`, with cookie `HttpOnly; Secure; SameSite=Strict`. CSRF uses a synchronizer token in the session plus an Origin check; this is custom because `csurf` is deprecated. | No native addon. Argon2id is the alternative (adds a native dependency). |
| ADR-16 | **Host-based routing**: when `Host` equals `PUBLIC_HOST`, only `/api/admin/*` and `/health` are served. On the private host, only `/api/v1/integrations/*` and `/health` are served. Everything else returns 404. HMAC is still mandatory. | REQ-INF-04 |
| ADR-17 | **Reservation skip ignores reservation status.** Any number inside any reservation (active, used or voided) is never allocated to apps. | The design's sample SQL filters `status='ACTIVE'`, which would hand voided numbers back to apps and contradict REQ-RES-05 (C-05). |
| ADR-18 | **Per-number reservation tracking**: a `reservation_number` row per reserved seq with state RESERVED, USED or VOIDED and a link to the invoice or void note. The range table holds purpose and owner. | REQ-RES-05/06 need per-number state for the register. Ranges are small. |
| ADR-19 | **FY and dates** are computed in `Asia/Kolkata` (fixed UTC+05:30, no DST) from the **issue timestamp**. The FY code is `YY(start)YY(end)`, e.g. `2627`. | Needs confirmation (B-07). |
| ADR-20 | **Uniqueness beyond the idempotency key**: also `UNIQUE(integration_id, source_transaction_id)` on events, and `UNIQUE(event_id)` on invoices. | Prevents a duplicate invoice when an app sends two keys for the same sale (B-08). |
| ADR-21 | **Callback delivery**: HTTPS required, or `http://*.railway.internal` when explicitly registered. Only URLs registered on the integration are called. No redirects followed. DNS resolved and private or link-local ranges blocked except the registered Railway-internal host. Timeout 10 s. Backoff with jitter, delivery history in DB. | Reconciles SSRF protection with infra's private callbacks (C-02). |
| ADR-22 | **Queues**: `invoice`, `pdf` and `callback` queues with bounded concurrency (`invoice` small, since numbering is serial; `pdf` 2 per 1 GB worker). Exponential backoff + jitter, and a terminal FAILED state recorded in PostgreSQL. | REQ-EVT-04 |
| ADR-23 | **Pagination** is keyset only (`created_at, id`), with a hard page-size cap. | Brief §9 |
| ADR-24 | **Testing**: Vitest + Supertest. Concurrency tests run against **real PostgreSQL** (local `postgresql-x64-18` service, plus a `postgres` service container in CI). Redis tests need a Redis instance (B-11). | Brief §10 |
| ADR-25 | **Deferred**: read replica, FY partitioning of `invoice` (partitioning forces the partition key into every unique constraint, which complicates `UNIQUE(series_id, seq)` and Prisma support), and email. | C-08 |

## Changes made during implementation (2026-11-30)

The user said "start all the stages", so the PROPOSED decisions above were adopted as written, except for the changes below.

| ADR | Change | Reason |
|---|---|---|
| ADR-04 | The BullMQ jobId is the **outbox row id** (a UUID), not the event id. | One event creates several jobs (invoice, PDF, callback). BullMQ rejects integer ids and ids containing `:`. A re-published outbox row still produces the same job. |
| ADR-06 | Checks run in the order key → timestamp → **signature → nonce**. The design order was key → timestamp → nonce → signature. | An unsigned request cannot use up a real client's nonce, and Redis is not touched by forged traffic. Replay protection is unchanged: a valid signature with a reused nonce is still rejected. |
| ADR-13 | Start commands are `node dist/src/api/server.js` and `node dist/src/worker/worker.js` (rootDir `.` keeps `src/`). | `tsc` needs `scripts/` and `src/` under one root. |
| ADR-15 | ~~`connect-redis` was replaced by a small in-repo `KvSessionStore`; cookie `sb_admin`.~~ **Superseded by ADR-33:** admin sessions were removed. `express-rate-limit` was replaced by a Redis fixed-window limiter that fails closed (still current). | connect-redis 11 is ESM-only and needs node-redis. The project uses ioredis with CommonJS. |
| ADR-18 | The per-number table is `reserved_number`. | Naming only. |
| ADR-26 (new) | Credit notes have their own series per FY: `CN/<FY>/<seq>`, and `TCN` on staging. Kinds are FULL and PARTIAL. PARTIAL credits a taxable value per line, and tax is recomputed at the original rate. | **ASSUMED B-05**. |
| ADR-27 (new) | GST rules: rates and HSN/SAC come from a finance-managed `product` catalogue (an unknown or inactive product fails the event; no rate is guessed). Discount is an absolute amount per line. Tax is rounded half-up per line and per component, with no invoice round-off. Exports and a GSTIN/state mismatch are rejected. | **ASSUMED B-04**. Needs CA sign-off. |
| ADR-28 (new) | At FY end, reserved numbers left unused are auto-voided by the hourly worker sweep. A reservation can be used only inside its FY. | **ASSUMED B-06**. |
| ADR-29 (new) | Invoice date is the IST calendar date of the issue time, and the FY is derived from it. | **ASSUMED B-07**. |
| ADR-30 (new) | The optional `payment.amount` must equal the computed total, or the event fails with `AMOUNT_MISMATCH`. | **ASSUMED B-08**. |
| ADR-31 (new) | `INTEGRATION_PUBLIC_ACCESS` and `ENFORCE_HOST_ROUTING` flags control exposure. The default is private-only integration routes, per infra. | **ASSUMED B-01/B-02**. |
| ADR-03 (amended) | Redis no longer holds admin sessions. It holds queues, nonces, rate limits and worker heartbeats only. Admin refresh-token state lives in PostgreSQL (`admin_refresh_token`). | ADR-33. |
| ADR-33 (new) | **Admin authentication is JWT-based** and replaces `express-session`. There is a 15-minute HS256 access JWT (`sb_at`) and an HS256 refresh JWT (`sb_rt`, default 7 days, **absolute** per login), signed with separate secrets and delivered only in HttpOnly, SameSite=Strict cookies (Secure in production). Refresh tokens rotate on every use and are stored only as SHA-256 hashes, grouped in families. Reuse of a rotated token revokes its family. Every access-token request also checks that the admin is ACTIVE and the family is unrevoked, so revocation is immediate. CSRF is HMAC(derived key, family id) plus the Origin check. The JWT code is in-repo (`node:crypto`, HS256 only, extra header parameters rejected). | Required by the JWT change request. Avoids a new dependency. Fixing a single algorithm removes `alg` confusion. The per-request family check keeps the old behaviour where logout and disable took effect at once. |
| ADR-32 (new) | Railway config uses the `railway.json` config-as-code format. Railway marks it deprecated and stops reading it on 2027-01-01. The replacement is `.railway/railway.ts`, migrated with `railway config migrate`. | Recorded as a production risk (R-03). |

## Dependency boundaries (Stage 1 target)

```
api/routes -> api/middleware -> modules/*/controller -> service -> repository -> infrastructure/database
worker/processors -> modules/*/service
modules/* -> shared/*, infrastructure/*     (never api/* or worker/*)
infrastructure/* -> shared/*                 (never modules/*)
shared/* -> nothing internal
```

Repositories are the only layer that touches Prisma. The numbering transaction lives in `invoice-series/number-allocator.service.ts`, which takes a transaction client.
