# Production Readiness Report: EFIQ Sync Billing backend

Date: 2026-11-30. **Verdict: NOT READY FOR PRODUCTION.** The code is complete enough for staging, but four of the go-live gates below are still open.

## 1. Go-live gates

| # | Gate | Status |
|---|---|---|
| G-1 | PostgreSQL integration and concurrency suites pass on a real Postgres | NOT IMPLEMENTED. The suites are written but have never run, because `.env.test` is missing. CI will run them. |
| G-2 | CI is green, including the Redis/BullMQ test and the Docker build | NOT IMPLEMENTED. Nothing has been pushed, and this folder is not a git repository. |
| G-3 | A CA or finance team has signed off the GST rules (B-04) and the credit-note scheme (B-05) | BLOCKED. Both currently run on ASSUMED defaults. |
| G-4 | The supplier's legal details and the invoice template are final (B-09) | BLOCKED |
| G-5 | The numbering load benchmark confirms throughput (REQ-PERF-01) | NOT IMPLEMENTED. The script is written but has not been run. |
| G-6 | Infra provisioning is done: Railway services, Redis set to `noeviction` + AOF, an S3 bucket with Object Lock and retention, IAM users, uptime check, alert routing | NOT IMPLEMENTED. These are infra tasks outside this repo. |
| G-7 | Railway config is migrated off `railway.json` before 2027-01-01 | NOT IMPLEMENTED (R-03) |

## 2. What is in place

### Financial correctness
- **Money arithmetic.** All money is integer paise, with no floats anywhere. Input strings are parsed with a strict decimal parser. Rounding is half-up and covered by unit tests.
- **Gapless numbering.** Numbers come from a lock on the series row in PostgreSQL, and `UNIQUE(series_id, seq)` is enforced. Reserved ranges are always skipped. Redis is never the counter.
- **Database-level guards.** Triggers stop invoices, lines and credit notes from being deleted or rewritten, stop the counter from moving backwards, and keep the audit log append-only. CHECK constraints enforce that amounts add up and that credited amounts stay within range.
- **No duplicate invoices.** There are two idempotency layers, the key and the source transaction, plus `UNIQUE(event_id)` on invoices.

### Security
- **Request signing.** Requests are signed with HMAC over the raw request bytes and compared with `timingSafeEqual`.
- **Replay protection.** There is a ±5 minute timestamp window and a nonce stored in Redis. If Redis is down, requests fail closed with a 503.
- **Secrets at rest.** Stored secrets are AES-256-GCM encrypted.
- **Admin access.** Passwords use scrypt. Authentication uses a 15-minute access JWT and a rotating refresh JWT (separate HS256 secrets) in HttpOnly, SameSite=Strict cookies. Refresh tokens are stored only as hashes, and reuse revokes the family (ADR-33). CSRF is checked with a family-bound token plus an Origin check. Accounts lock after repeated failures. A single `ADMIN` role is enforced on every admin route (router-level gate); admin passwords must be 8 to 256 characters.
- **Host routing.** Routing uses the raw `Host` header and ignores `X-Forwarded-Host`.
- **Callback SSRF guard.** Only registered URLs are called. HTTPS is required, except for `*.railway.internal`. DNS is checked at connect time and redirects are not followed.
- **PDF rendering.** The PDF renderer runs with JavaScript and network access turned off, and all template values are HTML-escaped.
- **Logging and error reporting.** Logs redact secrets and headers, and Sentry does not collect PII.

### Reliability
- **Outbox.** Events and their outbox rows are written in one commit.
- **Dispatch.** The dispatcher claims rows with `SKIP LOCKED` and a lease, and each job has a stable id.
- **Recovery.** A recovery sweep re-publishes jobs that got stuck or were lost from Redis.
- **Independent retries.** Invoice, PDF and callback retries are independent of each other, so a failed PDF or callback never re-issues an invoice. Exhausted jobs are reported as dead letters.
- **Graceful shutdown.** The API and worker shut down gracefully, and the worker writes a heartbeat.

## 3. Test status (honest)

| Suite | Count | Result |
|---|---|---|
| Unit: money, FY/IST, GSTIN, canonical JSON, document numbers, GST calculator, template escaping | 22 | **PASS** (local) |
| Security: HMAC verification against the client-package signer, replay, fail-closed, key states; SSRF guard (including a real connect-time block); encryption tamper; scrypt; CSRF | 20 | **PASS** (local) |
| Integration against PostgreSQL: event idempotency and races, issuance and GST, FY rollover, reservations, credit notes, immutability triggers, outbox/recovery, callbacks, PDF pipeline, HTTP API including admin auth, CSRF and roles | ~45 | **NOT RUN** |
| Concurrency against PostgreSQL: 80-way gapless numbering, reservation skip under load, duplicate event processing, racing reservations, racing cancellations | 6 | **NOT RUN** |
| Real Redis: BullMQ jobId de-duplication, atomic nonce and rate-limit window | 2 | **NOT RUN** (CI only) |

Expect a few fixes on the first database run. The areas most likely to need them are Postgres error-code mapping, the raw SQL enum casts and trigger messages, because none of these has run against a real server yet.

## 4. Risks

| ID | Risk | Mitigation |
|---|---|---|
| R-01 | The GST rules are assumed (ADR-27). A wrong rule produces legally incorrect invoices, and an issued invoice can only be corrected with a credit note. | Run staging with the `TEST` prefix only, and get CA sign-off before production. |
| R-02 | E-invoicing (IRN/QR) is not implemented. It becomes mandatory once EFIQ's turnover passes the threshold. | Confirm the threshold position with the CA. |
| R-03 | Railway stops reading `railway.json` on 2027-01-01. | Run `railway config migrate --apply` to produce `.railway/railway.ts` before that date. Deploys will fail after it. |
| R-04 | `npm audit` reports 3 high-severity findings in `effect` (ReDoS). The package is reachable only through the Prisma CLI, not the runtime. | Accepted. Upgrade Prisma when a fixed version is released. |
| R-05 | Puppeteer and Chrome in the Docker image have not been built or run on this machine, because Docker is not installed here. | The CI docker job builds the image. Render one PDF on staging. |
| R-06 | There is a single worker replica. Numbering throughput is limited by the series lock. | Run the benchmark. The worker can scale horizontally, and numbering stays correct under the lock. |
| R-07 | `INTEGRATION_SECRET_KEY` is an environment key. There is no KMS and no rotation tooling yet (the "v1:" prefix allows rotation later). | B-03 decision |
| R-08 | ESLint is not configured. Lint is a Prettier check only. | Add typescript-eslint. |
| R-09 | Branding logos are not rendered on PDFs. | Embed the logo as a data URI at registration time. |

## 5. Decisions needed from the business

- **B-04 GST:** rates, HSN/SAC codes, discounts, rounding, exports and e-invoicing. *ASSUMED.*
- **B-05 credit notes:** the series, partial credits and how refunds come in. *ASSUMED.*
- **B-06:** reservations at the end of the financial year. *ASSUMED.*
- **B-07:** which date goes on the invoice. *ASSUMED.*
- **B-08:** duplicate-sale rule and amount check. *ASSUMED.*
- **B-01/B-02:** private or public exposure. *ASSUMED private.*
- **B-03:** KMS. *ASSUMED env key.*
- **B-09:** supplier legal details and the template. *BLOCKED.*
- **B-10:** settlement reconciliation. *BLOCKED.*
