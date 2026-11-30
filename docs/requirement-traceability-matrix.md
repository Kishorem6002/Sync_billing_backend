# Requirement Traceability Matrix: EFIQ Sync Billing backend

Revised 2026-11-30 after a review against `requirements-analysis.md` and `architecture-decisions.md`. Requirement text is in `requirements-analysis.md`.

## Rules used in this matrix

**Status** says how far the *production functionality* has got. It is not a statement about code quality. The only values are IMPLEMENTED, PARTIALLY IMPLEMENTED, NOT IMPLEMENTED, BLOCKED and DEFERRED.

**Gating rule.** An ASSUMED blocker (B-01 to B-08) is **not** an approved requirement. A row that depends on an unapproved blocker is never IMPLEMENTED:
- **BLOCKED** when it depends on B-04 (GST), B-05 (credit notes), B-06 (reservation lifecycle), B-07 (invoice date / FY) or B-09. Code may exist for these rows, but it must not issue statutory documents in production until the blocker is approved.
- **PARTIALLY IMPLEMENTED** when it depends on B-01, B-02, B-03 or B-08. The code exists, but the assumption has not been verified.
- **DEFERRED** for B-10. Reconciliation is excluded from the initial release.

**Verification** codes:
- **U**: unit or security test written and *passing* locally.
- **D**: PostgreSQL test written but **never run**, because `.env.test` does not exist.
- **R**: real-Redis test that runs only in CI and has not run yet.
- **—**: no automated test.

**Depends on** lists blockers (B-xx) and PROPOSED ADRs that are not yet approved.

---

## Part A: Assumption register (B-01 to B-11)

Approval is recorded by changing an assumption's state to APPROVED, with the approver's name, the date, and the evidence. Until then, every dependent row stays gated as described above.

### B-01 / B-02: Integration exposure and callback addresses (contradiction C-02)

- **State:** ASSUMED. Not approved.
- **Exact assumption:**
  - Integration routes are **private only**. They are served on any host other than `PUBLIC_HOST`, and apps call `http://sync-billing-api.railway.internal:8080`.
  - `billing.efiqone.com` serves only `/api/admin/*` and `/health`.
  - Callbacks go to app URLs registered in the portal. A URL must be `https://` with a public address, or `http://<host>.railway.internal` (from `CALLBACK_PRIVATE_HOST_SUFFIXES`).
  - Two flags switch this: `INTEGRATION_PUBLIC_ACCESS=false` (set it to `true` to also serve integration routes on the public host) and `ENFORCE_HOST_ROUTING=true`.
- **Railway private networking, from Railway's documentation (read 2026-11-30):**
  - Private DNS is `<service>.railway.internal`. Traffic is plain `http://` inside a WireGuard tunnel.
  - **Services in different projects cannot talk over the private network. Neither can services in different environments of the same project.** Regions do not split the network.
  - Environments created after 2025-10-16 resolve to IPv4 and IPv6. Older ("legacy") environments resolve to **IPv6 only**.
  - The private network is **not available at build time**. Railway's docs don't say whether it is available during the pre-deploy step.
  - Railway's docs describe no fallback for reaching a service in another project. The only option is a public domain.
- **What this means for EFIQ:** the private-only design works **only if every EFIQ app runs in the same Railway project and environment as Sync Billing**: production apps alongside production, staging alongside staging. Nobody has checked this yet. An app in another project cannot reach the integration API at all, and the worker cannot reach that app's private callback URL.
- **Fallback behaviour today:**
  - If an app is outside the shared network, its calls fail. DNS does not resolve, and the shared client retries on network errors. Sync Billing never sees the request, so no invoice is issued and the app's billing record stays unsent.
  - The only fallback is a config switch: `INTEGRATION_PUBLIC_ACCESS=true` exposes integration routes on the public host. HMAC signing, timestamp and nonce checks still apply. On top of that, a per-integration rate limit applies.
  - For callbacks, register a public `https://` URL. Apps also poll `GET /transactions/:id` as a fallback (REQ-CB-04).
- **Code findings from the documentation check (not fixed; recorded here):**
  - F-1: The API binds to `::`. On Linux this normally accepts IPv4 too (dual-stack). That has not been confirmed on Railway.
  - F-2: **ioredis and BullMQ connections do not set `family: 0`.** Railway's library examples set it for legacy environments where Redis resolves to IPv6 only. Without it, Redis connections over `redis.railway.internal` can fail in such an environment. If Redis is down, the API fails closed with 503 and the worker cannot process jobs.
  - F-3: The callback address check accepts private IPv6 addresses for `*.railway.internal`. Railway's private ranges are not documented, so this has not been tested.
  - F-4: `preDeployCommand` (`prisma migrate deploy`) uses a private `DATABASE_URL`. Railway does not say whether the private network exists during pre-deploy.
- **Technical consequences if the assumption is wrong:** apps built to the app integration guide (G), which calls `https://billing.efiqone.com`, get 404 from host routing. Callbacks to public app URLs are rejected unless they use https.
- **Business consequence:** paid sales are not invoiced. They pile up on the app side as unsent requests and invoices are issued late. This is recoverable: sales can be re-sent with the same idempotency key, so no duplicate invoices result.
- **Dependent components:**
  - code: `hostRouting` (`security.middleware.ts`), `env.ts` flags, `callback-url.guard.ts`, `callback.service.ts`
  - config: `railway.api.json`
  - requirements: REQ-API-01..04, REQ-INF-04, REQ-INF-05, REQ-CB-05
- **Reversibility:** **REVERSIBLE.** It is a config flag and the registered callback URLs, with no data migration. Each app's base URL has to change at the same time.
- **Verification and approval:**
  - **Approver:** the CTO / infrastructure owner.
  - (a) Confirm in Railway that every app service is in the same project and environment as Sync Billing.
  - (b) On staging, from an app container, run `curl http://sync-billing-api.railway.internal:8080/health`. Expect 200.
  - (c) `POST https://<staging public host>/api/v1/integrations/test-connection` must return 404 while `INTEGRATION_PUBLIC_ACCESS=false`.
  - (d) Deliver one callback from the worker to the app's `*.railway.internal` URL.
  - (e) Run (b) and (d) in an environment created before 2025-10-16, if one is used, after fixing F-2.
  - (f) Confirm migrations run during pre-deploy.

### B-03: Storage of integration secrets (contradiction C-03)

- **State:** ASSUMED. Not approved.
- **Exact assumption:** API secrets and webhook secrets are stored in PostgreSQL. Each one is encrypted with AES-256-GCM using the env key `INTEGRATION_SECRET_KEY` (32 bytes, base64), rather than a KMS as the design document (D) says.
- **Encryption, as implemented** (`shared/security/encryption.ts`):
  - Envelope: `v1:` + base64(IV 12 bytes | tag 16 bytes | ciphertext).
  - A random IV is generated for every encryption.
  - The GCM tag detects tampering and a wrong key (unit tested).
  - Plaintext is needed at verification time, because HMAC cannot use a hash, so the API decrypts the secret on each request.
  - Admin endpoints show secrets only once and never return the encrypted fields (DB test written).
- **Key versioning:**
  - The `v1:` prefix leaves room for versioning. **Only one version is supported, and only one key is held at a time.**
  - The key id is not stored with the envelope. `v1` names the format, not a particular key.
- **Rotation of the encryption key: NOT IMPLEMENTED.**
  - Changing `INTEGRATION_SECRET_KEY` today makes every stored secret undecryptable. Every integration then fails authentication with 401, and every callback fails.
  - Rotation needs three pieces of work:
    1. A keyring (for example `INTEGRATION_SECRET_KEYS=v1:<k1>,v2:<k2>`): decrypt with any listed key, encrypt with the newest.
    2. A re-encryption script.
    3. Removal of the old key once no envelope uses it.
  - Rotating individual integration API keys and webhook secrets *is* implemented. That is separate from rotating the encryption key.
- **Recovery:**
  - **If the key is lost:** all integration secrets are unrecoverable. Every API key and webhook secret must be re-issued, and each app redeployed with its new credentials. Invoices, numbering and audit data are not affected. Every integration is down until it is re-issued.
  - **If the key leaks together with a database backup:** all integration secrets are exposed. Re-issue them all and rotate the key.
  - The key must therefore be stored separately from database backups, in a password manager or vault, with named custodians.
- **Technical consequence if the assumption is wrong:** moving to KMS means a re-encryption migration plus a KMS call or cache on every request. It adds latency and a new dependency.
- **Business consequence:** if the key is mishandled, there is a full integration outage until secrets are re-issued. No financial data is lost.
- **Dependent components:**
  - code: `SecretCipher`, `verifySignedRequest`, `rotateApiKey`, `rotateWebhookSecret`, `deliverCallback`
  - requirement: REQ-INT-13
- **Reversibility:** **REVERSIBLE**, but it takes a re-encryption migration.
- **Verification and approval:**
  - **Approver:** the security owner / CTO, who decides between the env key and KMS, and names the key custodians.
  - Tests:
    - Existing unit tests (U).
    - A **rotation drill on staging** once a keyring exists.
    - A **recovery drill**: restore a database backup into a scratch environment with the escrowed key, then verify one integration request.

### B-04: GST rules

- **State:** ASSUMED. Not approved. **GST calculation stays BLOCKED.**
- **Exact assumption** (ADR-27):
  - The GST rate and HSN/SAC come from the finance-managed `product` catalogue, keyed by `product_code`. An unknown or inactive product fails the event with `PRODUCT_NOT_CONFIGURED`. No rate is guessed.
  - Discount is an absolute rupee amount per line, applied before tax.
  - Tax is rounded half-up to the paisa per line and per component (CGST and SGST separately). There is no invoice-level round-off.
  - Intra-state means the customer's billing `state_code` equals the supplier's state. Inter-state supplies use IGST.
  - Customers outside India (exports) are rejected with `UNSUPPORTED_SUPPLY`.
  - A customer GSTIN whose state does not match the billing state is rejected.
  - Prices are tax-exclusive.
  - E-invoicing (IRN/QR) is out of scope.
- **Technical consequence:** the totals, the snapshot and the PDF all come from these rules. A rule change after go-live means a new calculator version, and existing invoices keep their old amounts.
- **Business consequence:**
  - Wrong tax lands on **statutory documents** that cannot be edited (database triggers freeze amounts). Correcting one takes a credit note plus a re-issued invoice, plus amended GSTR-1 entries, and possibly interest or penalties.
  - Rejecting exports and mismatched GSTINs may block real sales.
  - If EFIQ's turnover requires e-invoicing, invoices without an IRN are not valid B2B invoices.
- **Dependent components:**
  - code: `invoice-calculator.service.ts`, `product` catalogue, `issueInvoiceForEvent`, `issueReservedInvoice`, the credit-note tax recomputation, the PDF template totals
  - requirements: REQ-GST-01, 03, 04; REQ-API-07; REQ-EVT-03; REQ-RES-06 (Use); all of REQ-CN
- **Reversibility:** **DIFFICULT TO REVERSE.** Invoices already issued cannot be changed.
- **Verification and approval:**
  - **Approver:** EFIQ's Chartered Accountant and the head of finance, in writing.
  - Test: a **CA-signed golden fixture set** covering intra-state, inter-state, B2B GSTIN, discounts, multi-quantity, a 0% rate, paisa rounding edge cases and 31 March / 1 April, each with its expected amounts. Encode it as a unit test; it must pass before production.
  - The CA must also give the product catalogue (codes, HSN/SAC, rates) and the e-invoicing applicability.

### B-05: Credit notes

- **State:** ASSUMED. Not approved. **Credit-note issuance stays BLOCKED.**
- **Exact assumption** (ADR-26):
  - Credit notes have their own series per FY: `CN/<FY>/<5 digits>` in production and `TCN/<FY>/…` on staging. The series has no reservations.
  - **FULL** credits the remaining value of every line and sets the invoice to CANCELLED.
  - **PARTIAL** credits a taxable value per line, recomputes tax at the original rate and rounding, and may not exceed what is left.
  - Refunds reach Sync Billing when **the app forwards Razorpay `refund.processed`** to the new endpoint `POST /api/v1/integrations/credit-notes`. This endpoint is not in the app integration guide (G).
  - Admins can also issue credit notes from the portal.
  - The credit note date follows the B-07 rule.
- **Technical consequence:**
  - The series format is frozen into issued numbers.
  - The new endpoint needs a change in the shared client and in each app.
  - Pending invoices make the credit-note event retry.
- **Business consequence:** wrong numbering or wrong partial-credit rules produce statutory documents that cannot be withdrawn. Mistakes affect GSTR-1 credit/debit note reporting and the customer's input-tax credit.
- **Dependent components:**
  - code: `credit-note.service.ts`, the `credit_note` and `credit_note_line` tables, the CN series in `invoice_series` (`document_type CREDIT_NOTE`), `creditNoteRequestSchema`, the admin cancel endpoint, the `invoice.cancelled` and `credit_note.issued` callbacks
  - requirements: REQ-CN-01..04, REQ-NUM-04 (reversal half), REQ-CB-03 (two events)
- **Reversibility:** **DIFFICULT TO REVERSE** once any credit note has been issued.
- **Verification and approval:**
  - **Approvers:** the CA and the head of finance (numbering format, partial-credit rules), and the app owners (refund intake path).
  - Test: CA-signed fixtures for full credit, partial credit, multiple partials up to the total, and rejection of an over-credit.

### B-06: Reservation lifecycle

- **State:** ASSUMED. Not approved. **Statutory allocation that depends on it stays BLOCKED.**
- **Exact assumption** (ADR-28 / ADR-18):
  - A reservation belongs to one FY and can be used only within that FY.
  - Reserved numbers still unused after the FY ends are **automatically voided** by the hourly worker sweep, with a system note.
  - Numbers in a range can be voided one at a time (partial void) or all at once.
  - "Use" issues an invoice for an admin-entered customer and items on the **lowest** free reserved number, in order. Its date is the issue date (B-07), not a date chosen by the user.
  - A maximum of 1,000 numbers can be reserved per range.
  - Every reserved number, whatever its state, is skipped for apps (ADR-17, PROPOSED).
- **Technical consequence:** auto-void is irreversible because the database guard allows a reserved number to close only once. Voided numbers appear in the register.
- **Business consequence:**
  - Voided numbers must be reported as cancelled in the GSTR-1 document summary.
  - Auto-voiding a number finance still meant to use would force them to use a new number.
  - Finance may need to back-date a "Use" invoice, which these rules do not allow.
- **Dependent components:**
  - code: `reservation.service.ts` (`createReservation`, `takeNextReservedNumber`, `voidReservedNumbers`, `voidExpiredReservations`), the hourly sweep in `retry.scheduler.ts`, `issueReservedInvoice`, `seriesRegister`, the `reserved_number` guard trigger
  - requirements: REQ-RES-04..06, REQ-RES-08, REQ-RES-09
- **Reversibility:** **DIFFICULT TO REVERSE** once numbers have been voided or used.
- **Verification and approval:**
  - **Approvers:** the head of finance and the CA.
  - Test: the existing D tests, plus a staging walk-through of reserve → use → partial void → FY rollover that finance signs off against the register output.

### B-07: Invoice date and financial-year boundary

- **State:** ASSUMED. Not approved. **Number allocation depends on it and stays BLOCKED.**
- **Exact assumption** (ADR-29 / ADR-19):
  - The invoice date is the **IST calendar date of the moment the worker issues it**. It is not the payment date (`payment.paid_at`) or the transaction date.
  - That date picks the FY, and so the series and the number.
  - A sale paid at 23:58 IST on 31 March but processed at 00:01 on 1 April gets a number in the **new** FY.
- **Technical consequence:** the date and FY are frozen into the number and the invoice row. Database triggers forbid changing them.
- **Business consequence:**
  - A tax-period mismatch at month or year boundaries: revenue is recognised in a different period from the payment.
  - CGST Rule 47 timing (invoice within 30 days of supply for services) is not checked.
- **Dependent components:**
  - code: `istDateOnly`, `financialYearOf`, `lockSeries` (series per FY), `issueInvoiceForEvent`, `issueReservedInvoice`, credit-note issuance
  - requirements: REQ-NUM-01 (the FY segment), REQ-NUM-05, REQ-EVT-03
- **Reversibility:** **DIFFICULT TO REVERSE** for issued invoices.
- **Verification and approval:**
  - **Approvers:** the CA and the head of finance.
  - Test: boundary fixtures for 31 March 23:59:59 IST and 1 April 00:00 IST, for issue time and for payment time. Unit tests for the IST conversion exist (U). The rule itself needs approval.

### B-08: Duplicate-sale rule and amount check

- **State:** ASSUMED. Not approved.
- **Exact assumption** (ADR-20 / ADR-30):
  - **One invoice per `(integration, source_transaction_id)`, permanently.** A second idempotency key for the same source transaction returns 409 `DUPLICATE_TRANSACTION`.
  - The request schema has an **extra optional field `payment.amount`**, which is not in G. If it is present, it must equal the computed total exactly, or the event fails with `AMOUNT_MISMATCH`.
- **Technical consequence:** the uniqueness is a database constraint. The amount check runs before a number is allocated, so a failed check consumes no number.
- **Business consequence:**
  - If any app legitimately reuses a transaction id, its second sale is rejected and has to be invoiced by hand. Examples: subscription renewals sharing a Razorpay order, or a split payment.
  - The amount check catches price drift between app and catalogue, but it can reject sales where the app sends tax-inclusive amounts.
- **Dependent components:**
  - code: `insertEventIfAbsent` (second `ON CONFLICT` target), the `integration_event` unique index, `invoiceRequestSchema`, the amount comparison in `issueInvoiceForEvent`
  - requirements: REQ-API-06 (schema addition), ASM-08 (below)
- **Reversibility:** **REVERSIBLE**. Dropping a constraint or an optional check is a small additive migration. Adding the constraint back later fails if duplicates exist by then.
- **Verification and approval:**
  - **Approvers:** the business owner of each integrated app (ATS, EFIQ One, Rewards, Biometric), plus finance for the amount check.
  - Evidence: written confirmation that each app's `source_transaction_id` is unique per invoiceable sale, backed by a query of each app's payment data for repeated transaction ids.

### B-09: Supplier legal details and PDF template

- **State:** **BLOCKED.**
- The supplier legal details, signatory and declarations are missing, and the final layout has not been agreed. The template renders the snapshots it has, with placeholder legal wording.
- The test GSTIN `33AAACE1234F1ZD` is a fixture only.
- **Approver:** finance and the CA.

### B-10: Settlement reconciliation

- **State:** **DEFERRED**. It is excluded from the initial release, and the decision itself is still open.
- Nothing is implemented, and nothing in the initial release depends on it.

### B-11: Redis for tests

- **State:** RESOLVED for CI. **Unavailable locally.**
- **CI** (`.github/workflows/backend-ci.yml`):
  - Service container `redis:7` on port 6379, with a health check (`redis-cli ping`, 5 s interval, 10 retries).
  - `TEST_REDIS_URL=redis://localhost:6379`.
  - Postgres runs alongside in `postgres:17`, using database `sync_billing_test`.
- **Local:** there is no Redis, Docker or WSL on this machine.
  - `tests/integration/queue.redis.test.ts` is **skipped**.
  - Every other test uses `MemoryKeyValueStore`. These cover nonce, rate-limit and session *behaviour* but **not** real Redis atomicity, BullMQ job de-duplication, ioredis connection settings (see F-2), or Redis persistence.
- That coverage exists only in CI, which has not run yet.

### ASM-08: Source-transaction uniqueness

This requirement row exists because ADR-20 adds a rule that the source documents do not state.

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| ASM-08 | PARTIALLY IMPLEMENTED | `UNIQUE(integration_id, type, source_transaction_id)` → 409 `DUPLICATE_TRANSACTION` | D | B-08, ADR-20 |

---

## Part B: Requirements

### Numbering

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-NUM-01 | BLOCKED | Format and length ≤ 16 are implemented; the FY segment depends on the date rule | U, D | B-07 |
| REQ-NUM-02 | IMPLEMENTED | `allocateFromLocked` under the series lock | D (80-way concurrency) | — |
| REQ-NUM-03 | IMPLEMENTED | A number is taken only inside the issue transaction | D | — |
| REQ-NUM-04 | PARTIALLY IMPLEMENTED | No reuse and no delete are enforced by triggers. **Reversal by credit note is BLOCKED (B-05)** | D | B-05 |
| REQ-NUM-05 | BLOCKED | Series per FY, computed in IST | U, D | B-07 |
| REQ-NUM-06 | IMPLEMENTED | `lockSeries` (`FOR UPDATE`); no I/O while the lock is held | D | — |
| REQ-NUM-07 | IMPLEMENTED | Unique constraints on series, `(series_id, seq)` and `event_id` | D | — |
| REQ-NUM-08 | IMPLEMENTED | `INVOICE_SERIES_PREFIX`; env validation forces EFIQ in production only | U | — |
| REQ-NUM-09 | IMPLEMENTED | `max_number` 99,999 → `SERIES_EXHAUSTED` | — | — |

### Reservations

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-RES-01 | IMPLEMENTED | `createReservation`, admin API | D | — |
| REQ-RES-02 | IMPLEMENTED | Start must be ≥ `next_number`, checked under the lock | D | — |
| REQ-RES-03 | IMPLEMENTED | gist EXCLUDE constraint → 409 | D (incl. race) | — |
| REQ-RES-04 | PARTIALLY IMPLEMENTED | Skips every reservation whatever its state (C-05 handling) | D | ADR-17 (PROPOSED), B-06 |
| REQ-RES-05 | BLOCKED | `reserved_number` moves RESERVED → USED or VOIDED, once; partial void | D | B-06 |
| REQ-RES-06 | BLOCKED | Reserve, Use, Void and Register APIs. "Use" issues a GST invoice. The portal UI is not in this repo | D | B-04, B-06, B-07 |
| REQ-RES-07 | IMPLEMENTED | `ADMIN` role gate + `adminAudit` | D | — |
| REQ-RES-08 | BLOCKED | Auto-void at FY end (`voidExpiredReservations`) | D | B-06 |
| REQ-RES-09 | BLOCKED | The register shows VOIDED. There is no GSTR-1 document-summary export | D | B-06 |

### Integrations and authentication

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-INT-01 | IMPLEMENTED | `createIntegration`, admin API | D | — |
| REQ-INT-02 | IMPLEMENTED | Secrets shown once, never returned again | D | — |
| REQ-INT-03 | IMPLEMENTED | Key rotation with an overlap window; immediate revoke. (This is integration-key rotation, not encryption-key rotation; see B-03.) | U, D | — |
| REQ-INT-04 | IMPLEMENTED | PENDING → test-connect only; ACTIVE required for business routes; DISABLED → 401 | U, D | — |
| REQ-INT-05 | IMPLEMENTED | Header constants, required idempotency key | U, D | — |
| REQ-INT-06 | IMPLEMENTED | `canonicalRequest`, checked against the verbatim client code | U | — |
| REQ-INT-07 | IMPLEMENTED | ±300 s timestamp; Redis nonce; fails closed with 503 | U, D, R | — |
| REQ-INT-08 | PARTIALLY IMPLEMENTED | **Check order differs from the requirement**: signature is checked before nonce (ADR-06 change, not approved). The body cannot override identity | U, D | ADR-06 change |
| REQ-INT-09 | IMPLEMENTED | `requirePermission`, scoped to own invoices | D | — |
| REQ-INT-10 | PARTIALLY IMPLEMENTED | Branding is resolved from the key and snapshotted. **The logo is not rendered on the PDF** (the renderer has no network). Email fields are stored only | U | B-09 |
| REQ-INT-11 | IMPLEMENTED | Supplier, series, tax and template are resolved on the server only | D | — |
| REQ-INT-12 | IMPLEMENTED | Snapshots frozen by trigger; PDF written once | D | — |
| REQ-INT-13 | PARTIALLY IMPLEMENTED | AES-256-GCM with an env key. **Key rotation and keyring are not implemented** | U | B-03 |
| REQ-INT-14 | IMPLEMENTED | Separate deployments; prefix rules | — | — |

### Integration API

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-API-01 | PARTIALLY IMPLEMENTED | Endpoint returns 202. Whether apps can reach it is unverified | D | B-01 |
| REQ-API-02 | PARTIALLY IMPLEMENTED | `GET /transactions/:id` | D | B-01 |
| REQ-API-03 | PARTIALLY IMPLEMENTED | Presigned link, 300 s | D (storage faked) | B-01 |
| REQ-API-04 | PARTIALLY IMPLEMENTED | `POST /test-connection` | D | B-01 |
| REQ-API-05 | IMPLEMENTED | Error envelope and code table | U, D | — |
| REQ-API-06 | PARTIALLY IMPLEMENTED | Strict schema as specified, **plus the optional `payment.amount`, which is not in G** | U, D | B-08 |
| REQ-API-07 | BLOCKED | GST computed on the server | U, D | B-04 |
| REQ-API-08 | IMPLEMENTED | Idempotency-Key is required | D | — |
| REQ-API-09 | IMPLEMENTED | Same key + same payload returns the original; changed payload → 409; scoped per integration | D (20-way race) | — |

### Event pipeline

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-EVT-01 | IMPLEMENTED | Event + outbox in a single commit | D | — |
| REQ-EVT-02 | PARTIALLY IMPLEMENTED | **The jobId is the outbox id, not the event id as the requirement says** (ADR-04 change, not approved) | D, R | ADR-04 change |
| REQ-EVT-03 | BLOCKED | `issueInvoiceForEvent` in one transaction | D | B-04, B-07 |
| REQ-EVT-04 | IMPLEMENTED | Separate PDF and callback queues | D | — |
| REQ-EVT-05 | IMPLEMENTED | `integration_event`, `outbox` | D | — |
| REQ-EVT-06 | PARTIALLY IMPLEMENTED | Sentry events for lag, dead letters, FAILED events and failed callbacks. **No alert for 202 → generated taking over 60 s, and no routing** | — | — |

### GST

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-GST-01 | BLOCKED | `calculateInvoice` | U, D | B-04 |
| REQ-GST-02 | IMPLEMENTED | Integer paise, strict decimal parsing, INR only | U | — |
| REQ-GST-03 | PARTIALLY IMPLEMENTED | Data structure is complete. The snapshot contents follow B-04 | D | B-04 |
| REQ-GST-04 | BLOCKED | The ASSUMED rules (ADR-27). **E-invoicing is not implemented** | U | B-04 |

### Credit notes

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-CN-01 | BLOCKED | `issueAdminCreditNote` FULL | D | B-05, B-04, B-07 |
| REQ-CN-02 | BLOCKED | The app forwards the refund to `POST /credit-notes` (an endpoint not in G) | D | B-05 |
| REQ-CN-03 | BLOCKED | `invoice.cancelled` and `credit_note.issued` callbacks | D | B-05 |
| REQ-CN-04 | BLOCKED | `CN/<FY>/` series | D | B-05 |

### PDF and storage

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-PDF-01 | IMPLEMENTED | Puppeteer with JavaScript and network turned off | — (renderer faked; Chrome is only in the Docker image) | — |
| REQ-PDF-02 | PARTIALLY IMPLEMENTED | Write-once put and SHA-256. **Bucket, Object Lock and retention are infra and not done** | D (storage faked) | — |
| REQ-PDF-03 | NOT IMPLEMENTED | IAM (C-06) | — | — |
| Template (no REQ id) | BLOCKED | Renders from snapshots with placeholder legal text | U | B-09 |

### Callbacks

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-CB-01 | IMPLEMENTED | Signature headers verified with the client code | U, D | — |
| REQ-CB-02 | IMPLEMENTED | `callbackBody` | U | — |
| REQ-CB-03 | PARTIALLY IMPLEMENTED | `invoice.generated`, `invoice.failed` and `invoice.document.generated` exist. **`payment.updated` has no source event.** The two credit-note events are BLOCKED (B-05) | D | B-05 |
| REQ-CB-04 | IMPLEMENTED | 10 attempts with backoff and jitter, plus history. (The attempt count is an engineering choice; no source document sets it.) | D | — |
| REQ-CB-05 | PARTIALLY IMPLEMENTED | Registered URLs only, connect-time SSRF guard, private http to `*.railway.internal`. Reaching apps over the private network is unverified | U | B-02 |
| REQ-CB-06 | IMPLEMENTED | Callback and event replay endpoints | D | — |

### Admin

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-ADM-01 | IMPLEMENTED | Host routing (the public host serves admin routes, as infra I says) | D | — |
| REQ-ADM-02 | IMPLEMENTED (amended) | scrypt, access/refresh JWTs in HttpOnly cookies with refresh rotation and reuse detection (ADR-33), CORS, CSRF + Origin check, lockout | U, D | — |
| REQ-ADM-03 | PARTIALLY IMPLEMENTED | Backend endpoints exist. The portal UI is not in this repo. The invoice and cancel screens depend on blocked rows | D | B-04, B-05, B-06 |
| REQ-ADM-04 | IMPLEMENTED (amended) | Single `ADMIN` role with full access; FINANCE removed (migration `20261201000000_admin_role_single`) | D | — |
| REQ-ADM-05 | IMPLEMENTED | Append-only `audit_log` | D | — |
| REQ-ADM-06 | DEFERRED | Excluded from the initial release | — | B-10 |

### Infrastructure

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-INF-01 | PARTIALLY IMPLEMENTED | Railway config files written. Nothing is provisioned or deployed. **Same-project / same-environment placement has not been confirmed** | — | B-01 |
| REQ-INF-02 | PARTIALLY IMPLEMENTED | Dockerfile. **The start path is `dist/src/...`, which differs from the infra doc (I) and from ADR-13's own text.** Private-network access during pre-deploy is undocumented (F-4) | — | ADR-13 |
| REQ-INF-03 | PARTIALLY IMPLEMENTED | `/health`; no external uptime check | D | — |
| REQ-INF-04 | PARTIALLY IMPLEMENTED | `hostRouting` reads the raw Host header; the private-only default is ASSUMED | D | B-01 |
| REQ-INF-05 | NOT IMPLEMENTED | Railway networking. Private DNS works only within the same project and environment | — | B-01 |
| REQ-INF-06 | NOT IMPLEMENTED | Redis `noeviction` + AOF is service configuration. **Code defect F-2: ioredis lacks `family: 0`** | — | B-01 |
| REQ-INF-07 | IMPLEMENTED | `env.ts` validation | U | — |
| REQ-INF-08 | PARTIALLY IMPLEMENTED | The code separates prefixes. The environments are not provisioned | — | — |
| REQ-INF-09 | PARTIALLY IMPLEMENTED | The workflow is written but has not run. Lint is Prettier only; there is no ESLint | — | — |
| REQ-INF-10 | IMPLEMENTED | Additive migrations; `migrate.ts` verifies them | — | — |
| REQ-INF-11 | PARTIALLY IMPLEMENTED | Sentry on the API and worker only | — | — |

### Performance

| ID | Status | Where | Verification | Depends on |
|---|---|---|---|---|
| REQ-PERF-01 | PARTIALLY IMPLEMENTED | The benchmark script exists but has not been run | — | — |
| REQ-PERF-02 | IMPLEMENTED | Stateless API, queue-buffered worker | — | — |
| REQ-PERF-03 | DEFERRED | ADR-25 | — | — |

---

## Part C: Contradictions between the three documents (found 2026-11-30)

| ID | Contradiction | Where | Effect |
|---|---|---|---|
| X-01 | The ADR document says PROPOSED decisions "were adopted as written" and labels ADR-26..31 "ASSUMED". But its own status legend allows only ACCEPTED, PROPOSED and OPEN, and none of ADR-10..32 has been approved. | `architecture-decisions.md`, "Changes made during implementation" | Proposals are worded as if adopted. They should remain PROPOSED or OPEN. Not edited, because only the matrix and the progress document were in scope. |
| X-02 | REQ-INT-08 (D) fixes the check order as key → time → **nonce → signature**. The ADR-06 change reverses nonce and signature. | requirements §INT, ADR-06 | Engineering changed a documented requirement without approval. The matrix marks the row PARTIALLY. |
| X-03 | REQ-EVT-02 says jobId = **event id**. ADR-04 (ACCEPTED) says "event or outbox id". The ADR-04 change says outbox id. | requirements §EVT, ADR-04 | Unapproved deviation. The matrix marks the row PARTIALLY. |
| X-04 | The start command is `dist/server.js` in REQ-INF-02 (I), `dist/api/server.js` in ADR-13, and `dist/src/api/server.js` in the code and the ADR-13 change. | requirements C-01, ADR-13 | There are three different values. The ADR-13 body text is stale. |
| X-05 | REQ-API-06 (G) defines the request fields. The code adds an optional `payment.amount` (B-08) and a new endpoint, `POST /credit-notes` (B-05). Neither appears in G or in the requirements analysis. | requirements §API, ADR-26/30 | The API contract was extended without approval. The shared client and app guide do not cover it. |
| X-06 | ADR-18 names the table `reservation_number`; the schema uses `reserved_number`. | ADR-18 | Naming only. |
| X-07 | ADR-15 (PROPOSED) specifies `connect-redis`; the code used `KvSessionStore`. | ADR-15, ADR-33 | **Resolved by removal:** admin sessions were replaced by JWT authentication (ADR-33). The infra reference doc still describes a session cookie and `ADMIN_SESSION_SECRET`. |
| X-08 | Infra (I) puts integration routes and callbacks on the private network. Railway does not route the private network across projects or environments, so this is possible only if all apps share Sync Billing's project and environment. No source document says they do. | C-02, B-01/B-02 | New finding. It needs infrastructure confirmation. |
| X-09 | The previous matrix version (same day) marked rows "IMPLEMENTED (ASSUMED B-0x)". | this document, earlier version | Corrected here by the gating rule. |
| X-10 | REQ-CN-02 (D) has refunds coming from Razorpay `refund.processed`. Deferred-items §13 says Razorpay webhooks are handled in the apps. The code assumes apps forward refunds. | requirements §CN, §13 | This is consistent only under the B-05 assumption. |
