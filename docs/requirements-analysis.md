# Requirements Analysis — EFIQ Sync Billing

Stage 0 audit, 2026-11-30. Requirement IDs (`REQ-*`) are used by the later traceability matrix.

## 1. Source documents

| Expected name | Found as | Location | Version / date |
|---|---|---|---|
| `appitgration.html` | `app-integration.html` (spelling variant) | `D:\EFIQ_SOLUTIONS\Sync_Billing\` | App integration guide, 29 Nov 2026 |
| `index.hrml` | `index.html` (`index.hrml` does not exist) | `D:\EFIQ_SOLUTIONS\Sync_Billing\` | Design record v1.4, 29 Nov 2026 |
| `infra.html` | `infra.html` | `D:\EFIQ_SOLUTIONS\Sync_Billing\` | Infrastructure, 30 Nov 2026 |

Abbreviations below: **D** = `index.html`, **G** = `app-integration.html`, **I** = `infra.html`.

**Searched:** `D:\EFIQ_SOLUTIONS\**` for `*.html, *.hrml, *.htm, *.md, *.pdf, *.docx` (excluding `node_modules`).

**Not found:**
- the "v1.0 specification" that D says it extends ("sections 3, 4 and 8")
- any GST rate, HSN/SAC or product-catalogue document
- any credit-note numbering document
- any admin-portal API specification
- any invoice PDF template or layout specification

**Unrelated files:** `D:\EFIQ_SOLUTIONS\context.md` and `graphify-out/*` belong to another project. They contain zero mentions of "sync billing" or "invoice".

**Sample values:** all three documents say their keys, IDs, GSTIN, domains, bucket names and throughput figures are samples or illustrative.

## 2. Invoice series and numbering

| ID | Requirement | Src |
|---|---|---|
| REQ-NUM-01 | One shared series for every integration. Format `<PREFIX>/<FY>/<5-digit seq>`, e.g. `EFIQ/2627/00042` (15 chars, at most 16 per CGST Rule 46(b)). | D |
| REQ-NUM-02 | Numbers are consecutive (+1). The only gaps are reserved numbers. | D |
| REQ-NUM-03 | A number is taken only at issue, never for a draft. | D |
| REQ-NUM-04 | Numbers are never reused. A cancelled invoice keeps its number and is reversed by a credit note. | D |
| REQ-NUM-05 | The series resets yearly on 1 April (`EFIQ/2728/00001`). | D |
| REQ-NUM-06 | Allocation locks the series row (`SELECT … FOR UPDATE`) in PostgreSQL. No PDF or network calls are made while the lock is held. | D |
| REQ-NUM-07 | One ACTIVE series per GSTIN + FY. `invoice` has UNIQUE `(series_id, seq)` and a unique event reference, and invoices are never deleted. | D |
| REQ-NUM-08 | The prefix comes from env `INVOICE_SERIES_PREFIX`. Staging uses `TEST/2627/` and never issues a real number. | I |
| REQ-NUM-09 | Capacity is 99,999 per year. The alternative format `EFIQ2627/000042` is mentioned but not adopted. | D |

## 3. Reservations

| ID | Requirement | Src |
|---|---|---|
| REQ-RES-01 | Finance or admin reserve a range with a purpose, e.g. 00043–00045 for "Website project invoices". | D |
| REQ-RES-02 | Only future numbers can be reserved: `start >= next_number`, checked under the series lock. | D |
| REQ-RES-03 | Ranges cannot overlap. Enforced by `EXCLUDE USING gist (series_id WITH =, int4range(start_no,end_no,'[]') WITH &&)`. | D |
| REQ-RES-04 | The allocator skips reserved ranges. When an app reaches 00043 it gets 00046. | D |
| REQ-RES-05 | Each reserved number ends as USED (an invoice was issued for that purpose) or VOIDED (closed with a note). It never returns to the apps. | D |
| REQ-RES-06 | The admin portal supports Reserve, Use (issue on the next free reserved number), Void and Register (every number, in order, with where it went). | D |
| REQ-RES-07 | Only the admin and finance roles may reserve, use or void. Every action is audit-logged. **Superseded (2026-11-30):** only the single `ADMIN` role exists; ADMIN may reserve, use or void. | D |
| REQ-RES-08 | Reservations end with the financial year. | D |
| REQ-RES-09 | Voided numbers are reported as cancelled in the GST return. Reserved numbers should be used within days. | D (operational) |

## 4. Integration authentication and branding

| ID | Requirement | Src |
|---|---|---|
| REQ-INT-01 | Supports N integrations, each registered in the admin portal with name, code, description, environment, callback URL, permissions and branding. Adding one needs no code change. | D |
| REQ-INT-02 | The portal generates a key ID (public), an API secret and a webhook secret. Secrets are shown once. | D |
| REQ-INT-03 | Rotation keeps the old key valid for an overlap window. Revocation is immediate. | D |
| REQ-INT-04 | Lifecycle: register, generate keys, test connection (`POST /api/v1/integrations/test-connection`), then admin sets it Active. Disabled or revoked keys are rejected. | D, G |
| REQ-INT-05 | Headers: `X-API-Key-ID`, `X-Timestamp` (unix seconds), `X-Nonce` (UUID, new per attempt), `X-Signature`, `Idempotency-Key`. | D, G |
| REQ-INT-06 | Canonical string is `METHOD\nPATH?QUERY\nTIMESTAMP\nNONCE\nhex(SHA256(raw body))`. Signature is `hex(HMAC-SHA256(api_secret, canonical))`. A GET hashes the empty string. | G |
| REQ-INT-07 | The timestamp must be within ±5 minutes. The nonce must be unused, otherwise the request is rejected. | D |
| REQ-INT-08 | Checks run in order: key, then time, nonce, signature, permission + rate limit, then identity + branding are attached. The body cannot override identity or branding. | D |
| REQ-INT-09 | Permissions are per integration, e.g. "create invoices" and "read its own invoices". | D |
| REQ-INT-10 | Branding is resolved from the key: logo, accent colour, support contact and default line description, plus email sender and reply-to later. Per sale, apps send only content such as the line description. | D |
| REQ-INT-11 | Supplier name, GSTIN, address, series, tax rules and template layout are the same on every invoice. | D |
| REQ-INT-12 | Old invoices keep the branding they were issued with: snapshot plus a PDF stored at issue time. | D |
| REQ-INT-13 | Integration API and webhook secrets are stored encrypted in Postgres with `INTEGRATION_SECRET_KEY`. | I (conflicts with D, see C-03) |
| REQ-INT-14 | Staging and production integrations are registered separately. | D, G |

## 5. Integration API contract (from client package G §1)

| ID | Endpoint / behaviour |
|---|---|
| REQ-API-01 | `POST /api/v1/integrations/invoices`, body `InvoiceRequest`, replies **202** `{success:true, event_id, status:"PROCESSING"}` |
| REQ-API-02 | `GET /api/v1/integrations/transactions/:sourceTransactionId` replies `{event_id, status: ACCEPTED\|PROCESSING\|COMPLETED\|FAILED, invoice_id?, invoice_number?, invoice_status?: ISSUED\|CANCELLED, error_code?}` |
| REQ-API-03 | `GET /api/v1/integrations/invoices/:invoiceId/document` replies `{url, expires_at}` with a short-lived presigned link. The integration may read only its own invoices. |
| REQ-API-04 | `POST /api/v1/integrations/test-connection` replies `{success:true, integration:"<CODE>"}` |
| REQ-API-05 | Errors use `{error:{code, message}}`. 400, 401, 403, 409 and 422 are permanent for the client; 429 and 5xx are retryable. |
| REQ-API-06 | `InvoiceRequest` fields: `source_transaction_id`; `customer{external_customer_id, name, email, phone?, gstin?, billing_address{address_line_1, address_line_2?, city, state, state_code, postal_code, country}}`; `transaction{transaction_date, currency:"INR", description}`; `items[]{product_code, name, description?, quantity, unit_price, discount?}` (decimal strings); `payment{status:"PAID", method, transaction_reference, order_reference?, paid_at}` |
| REQ-API-07 | Apps send base (pre-tax) prices and the customer's state code. Sync Billing calculates GST and assigns the number. |
| REQ-API-08 | Idempotency key is `<APP_CODE>-<transactionId>`, the same on every retry with the same frozen body. |
| REQ-API-09 | The same key with the same payload returns the original event. The same key with a changed payload returns 409. Scope is per integration (`UNIQUE(integration_id, idempotency_key)`). |

## 6. Event processing, outbox and queues

| ID | Requirement | Src |
|---|---|---|
| REQ-EVT-01 | The API verifies the request, writes the event and an outbox row in one commit, and returns 202. It never waits for the invoice, PDF, S3 or callback. | D |
| REQ-EVT-02 | The outbox dispatcher enqueues to BullMQ with the event ID as the job ID. | D |
| REQ-EVT-03 | The worker issues the invoice in one transaction: lock series, skip reservations, take the number, then write invoice, lines, GST snapshot and callback outbox row, then commit. | D |
| REQ-EVT-04 | PDF and callback are separate jobs, each retried independently. They never re-issue. | D |
| REQ-EVT-05 | `integration_event` stores accepted requests, payload hash and status. `integration_outbox` is written in the same commit. | D |
| REQ-EVT-06 | Alerts fire on outbox lag (> 2 min unqueued), dead-letter jobs, FAILED events, callbacks failing after the schedule, and more than 60 s from 202 to `invoice.generated`. | I |

## 7. Invoice, GST and credit notes

| ID | Requirement | Src |
|---|---|---|
| REQ-GST-01 | Intra-state supply (customer state code = supplier state) is CGST + SGST; otherwise IGST. Driven by `state_code`, e.g. "33" = Tamil Nadu. | G |
| REQ-GST-02 | Amounts are decimal strings, never floats. Currency is INR only. | G |
| REQ-GST-03 | The invoice carries line items, a GST snapshot, the PDF hash, independent statuses, the source app, an optional `reservation_id`, and Razorpay payment + order IDs as references. | D |
| REQ-GST-04 | The **rate source, HSN/SAC mapping, discount semantics and rounding are NOT specified** (see B-04). | — |
| REQ-CN-01 | Cancelling an invoice keeps its number and issues a credit note against it. The admin portal performs cancellation. | D |
| REQ-CN-02 | Razorpay `refund.processed` produces a credit note against the original invoice. **The intake path is unspecified** (see B-05). | D |
| REQ-CN-03 | Callbacks `invoice.cancelled` and `credit_note.issued{credit_note_number}` exist. App state becomes CANCELLED. | G |
| REQ-CN-04 | **Credit-note numbering is NOT specified** (see B-05). | — |

## 8. PDF, storage and callbacks

| ID | Requirement | Src |
|---|---|---|
| REQ-PDF-01 | The worker renders PDFs with Puppeteer (headless Chrome). The worker gets about 1 GB of memory. | I |
| REQ-PDF-02 | PDFs are stored in a private S3 bucket in ap-south-1 with Object Lock (prod), kept about 8 years, and served by short-lived links. Buckets: `efiq-invoices-prod` (Object Lock) and `efiq-invoices-staging` (no lock). | I, D |
| REQ-PDF-03 | One IAM user per environment: put for the worker, get for the API, delete for nobody. | I (see C-06) |
| REQ-CB-01 | Callback signature is `hex(HMAC-SHA256(webhook_secret, TIMESTAMP + "\n" + raw body))`, sent in headers `X-Timestamp` and `X-Signature`. | G |
| REQ-CB-02 | Callback body is `{event_id (unique, for dedupe), event, created_at, data{source_transaction_id, invoice_id?, invoice_number?, invoice_status?, document_status?, credit_note_number?, error_code?}}`. | G |
| REQ-CB-03 | Callback events: `invoice.generated`, `invoice.failed`, `invoice.cancelled`, `invoice.document.generated`, `credit_note.issued`, `payment.updated`. | G |
| REQ-CB-04 | A receiver answers 2xx after saving. On a non-2xx answer Sync Billing retries with backoff. Apps poll REQ-API-02 every 15 minutes as a fallback. | G |
| REQ-CB-05 | The worker calls only URLs registered in the portal. | I |
| REQ-CB-06 | Replays are possible from the admin portal ("replays"). | I |

## 9. Admin

| ID | Requirement | Src |
|---|---|---|
| REQ-ADM-01 | Admin routes live under `/api/admin/*`, public only, at `billing.efiqone.com`. | I |
| REQ-ADM-02 | Login is email + password with a session cookie. `ADMIN_SESSION_SECRET` signs sessions. CORS is limited to `https://billing-admin.efiqone.com`. **Superseded (2026-11-30, ADR-33):** login issues an access JWT and a rotating refresh JWT in HttpOnly cookies, signed with `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET`. There is no session cookie and no `ADMIN_SESSION_SECRET`. The CORS limit is unchanged. | I |
| REQ-ADM-03 | Portal screens: integrations, series, reservations, invoices (including raising invoices for reserved purposes and cancelling with credit notes), the register, and replays. | D, I |
| REQ-ADM-04 | Roles named: admin, finance. **Superseded (2026-11-30):** one administrative role, `ADMIN`, with full access; there is no FINANCE role. | D |
| REQ-ADM-05 | `audit_log` is append-only and records who reserved, used, voided or cancelled what. | D |
| REQ-ADM-06 | Daily Razorpay settlement report reconciled against issued invoices in the portal. | D (see B-10) |

## 10. Infrastructure and deployment

| ID | Requirement | Src |
|---|---|---|
| REQ-INF-01 | Railway Singapore runs 4 services: `sync-billing-api` (2 replicas, public + private), `sync-billing-worker` (1 replica, private, no health path, restart ALWAYS), PostgreSQL and Redis (volumes). | I |
| REQ-INF-02 | One Dockerfile and image. Start commands `node dist/server.js` / `node dist/worker.js` (see C-01). The API runs `npx prisma migrate deploy` as its pre-deploy step. | I |
| REQ-INF-03 | Health checks `/health` gate every deploy. An uptime check calls it every minute. | I |
| REQ-INF-04 | Route exposure: `/api/v1/integrations/*` private only; `/api/admin/*` public only; `/health` both. Enforced by the Host header (`billing.efiqone.com` serves only admin + health). | I |
| REQ-INF-05 | The private address is `http://sync-billing-api.railway.internal:8080`. There is no TCP proxy for the DB or Redis in production. | I |
| REQ-INF-06 | Redis runs with `noeviction` and AOF on, and holds BullMQ, nonces and rate limits. | I |
| REQ-INF-07 | Env vars: `NODE_ENV, PORT=8080, DATABASE_URL, REDIS_URL, INVOICE_SERIES_PREFIX, PUBLIC_HOST, CORS_ORIGIN, INTEGRATION_SECRET_KEY, ADMIN_SESSION_SECRET, AWS_REGION=ap-south-1, S3_INVOICES_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, SENTRY_DSN`. **Amended (2026-11-30, ADR-33):** `ADMIN_SESSION_SECRET` is replaced by `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `JWT_ISSUER`, `JWT_AUDIENCE` (required), `JWT_ACCESS_TTL`, `JWT_REFRESH_TTL` and `ADMIN_AUTH_COOKIE_DOMAIN` (optional). | I |
| REQ-INF-08 | Production and staging are fully isolated (DB, Redis, vars, domain, series, keys, bucket). Production deploys from `main`, staging from `develop`. | I |
| REQ-INF-09 | CI runs on each PR: lint, type check, unit tests and a numbering concurrency test against throwaway Postgres. | I |
| REQ-INF-10 | Migrations are additive (rollback = redeploy the previous version). The worker updates after the API. | I |
| REQ-INF-11 | Sentry on the API, worker and portal. Disk alert at Postgres volume > 80%; Redis memory alert. | I |

## 11. Performance (design targets, unverified)

| ID | Requirement | Src |
|---|---|---|
| REQ-PERF-01 | ~5 ms lock per invoice, ~200/s numbering ceiling. These are estimates and must be confirmed by load test. | D |
| REQ-PERF-02 | The API is stateless and scales horizontally. Only numbering is serial. BullMQ absorbs spikes. | D |
| REQ-PERF-03 | Reads and reports use a read replica; invoice rows are partitioned by FY. | D (see C-08, deferred) |

## 12. Contradictions found between documents

| ID | Conflict | Proposed handling |
|---|---|---|
| C-01 | I: start commands are `node dist/server.js` and `dist/worker.js`. The scaffold is `src/api/server.ts` and `src/worker/worker.ts`, which compile to `dist/api/server.js` and `dist/worker/worker.js`. | Update the Railway start commands (ADR-13). |
| C-02 | G and D: apps call `https://billing.efiqone.com`, and callbacks go to public URLs (`https://ats.efiqone.com/...`). I: integration routes are **private only** (`sync-billing-api.railway.internal:8080`), the public host serves only admin and health, and callbacks go to private app addresses. | **B-01/B-02** |
| C-03 | D: keys are "stored in KMS, never in plain text". I: secrets are encrypted in Postgres with `INTEGRATION_SECRET_KEY`. | **B-03**. Proposal: follow I. |
| C-04 | 202 response returns `status:"PROCESSING"` (G), but `ACCEPTED` is also a listed event state. | Persist ACCEPTED, return the documented 202 body unchanged. |
| C-05 | D's sample SQL skips only `status='ACTIVE'` reservations, but D also says voided numbers never return to apps. | Skip all reservations regardless of status (ADR-17). |
| C-06 | I: "one IAM user per environment: put for worker, get for API", but the API and worker share the same variables. | Two IAM users per environment, or one user with get + put (no delete). Minor; needs an infra decision. |
| C-07 | D: an outbox row is written "in the same commit as the event", but the worker also writes callback outbox rows. | Consistent: one outbox table with typed rows. |
| C-08 | D: read replica and FY partitioning, while I has no replica service. | Mark DEFERRED. |

## 13. Deferred or out of scope

| Item | Basis |
|---|---|
| Email delivery of invoices | D ("future plan", "later phase") |
| OAuth2 client credentials | D ("if EFIQ later wants") |
| Admin portal UI (Next.js on Netlify) | Separate deployable. This repo provides only `/api/admin/*`. |
| App-side changes (shared client, app migrations, Razorpay webhooks in apps) | G, implemented in each EFIQ app, not here |
| Read replica, FY partitioning | Proposed DEFERRED, see C-08 |
| Settlement reconciliation | Pending decision B-10 |
