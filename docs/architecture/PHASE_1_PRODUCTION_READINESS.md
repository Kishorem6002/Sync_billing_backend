# Sync Billing: Phase 1 production-readiness foundation

Date: 2026-12-02 · Scope: `backend/` · Baseline commit: `ca75a80` (uncommitted changes on top; nothing staged or committed)

**This phase does not change throughput.** It makes benchmarks safe to run and makes the system observable enough to measure where the limits are. Nothing here shows that the system can sustain 3,000 PDFs/minute, and no benchmark was run.

Evidence tags: **[V]** verified in source in this repository · **[T]** verified by a check executed in this phase · **[E]** estimate derived from verified constraints · **[A]** assumption, unverified · **[U]** unknown.

---

## 1. What changed

| Area | Files | Behaviour change |
|---|---|---|
| Benchmark guard (new) | `scripts/lib/benchmark-guard.ts` | New, reusable module |
| Guard wired in | `scripts/perf/s3-perf.ts`, `scripts/bench-series.ts`, `scripts/bench-numbering.ts`, `scripts/memory/api-harness.ts`, `scripts/e2e/run-e2e.ts`, `scripts/e2e/reconcile.ts` | Scripts refuse to run unless the guard passes. The old name-contains-"test" checks are removed because they are insufficient. |
| Throughput metrics | `src/modules/events/event.service.ts`, `src/worker/processors/invoice.processor.ts`, `src/worker/processors/pdf.processor.ts`, `src/modules/outbox/outbox.dispatcher.ts`, `src/modules/pdf/pdf-renderer.service.ts`, `src/modules/pdf/pdf.service.ts`, `src/modules/storage/s3.service.ts`, `src/worker/worker.ts` | Counters and histograms only. One extra primary-key read per newly GENERATED event-driven document (§2.3). |
| Capacity snapshot (new) | `src/infrastructure/monitoring/capacity.ts`, `src/modules/admin/capacity.service.ts`, `src/modules/admin/admin.controller.ts`, `src/api/routes/admin.routes.ts` | New `GET /api/admin/capacity` endpoint (`operations:read`) |
| Supporting | `src/infrastructure/monitoring/metrics.ts` (`gaugeValue`), `src/infrastructure/redis/redis.ts` (`getByPattern`, `REDIS_CLIENT_SETTINGS`), `src/infrastructure/redis/redis-keys.ts` (`workerCapacity`), `src/infrastructure/database/prisma.ts` (`DB_POOL_SETTINGS`) | Values unchanged; constants extracted so the snapshot reports what is really configured |

The following are **unchanged**: schema and migrations, numbering rules, PDF render concurrency, BullMQ lock duration (the expression moved to `pdfLockDurationMs()` with the identical formula `max(60 s, 2 × PDF_RENDER_TIMEOUT_MS)`), retry policies, worker topology, API contracts, frontend, deployment files. The pre-existing ` D README.md` deletion is untouched.

---

## 2. Metrics

### 2.1 How the metrics system works [V]

`src/infrastructure/monitoring/metrics.ts` keeps one in-process registry per process. Every `METRICS_LOG_INTERVAL_MS` (default 60 s; `0` disables it) the reporter writes one structured log line, `msg="metrics"`, containing:

- **counters**: cumulative since process start, and reset on restart;
- **gauges**: the last value set;
- **histograms**: a reservoir of 5,000 samples covering only the interval since the previous line (`count, avg, p50, p95, p99, max`).

There is no Prometheus endpoint. So:

- **Rate** = Δcounter between two consecutive lines of the same process ÷ interval, summed over processes. Restarts reset counters, so treat a negative Δ as a restart.
- **Histogram percentiles are per process and per interval.** They cannot be merged exactly across processes. Use `count` and `avg` for fleet-wide weighting, and the worst process's p95/p99 for alerting.
- **Label rules:** every label added in this phase takes a value from a closed enum (listed below). No invoice, customer, event, API-key or worker identifiers are used as labels.

### 2.2 What "completed" means

| Term | Metric | Meaning |
|---|---|---|
| queued | `outbox_published_total{kind="RENDER_PDF"}` | Outbox row published to Redis. BullMQ ignores an add with a jobId it still retains, so a re-publish counts here but creates no second job. |
| active / started | `jobs_started_total{queue="pdf"}` and gauge `queue_jobs{queue="pdf",state="active"}` | A worker picked the job up. Includes retries and stalled re-runs. |
| BullMQ completed | `jobs_completed_total{queue="pdf"}` | The processor returned. **Not a PDF count**: it includes `ALREADY_DONE` and `NOT_FOUND`. |
| failed | `jobs_failed_total{queue}`, `jobs_exhausted_total{queue}`, `pdf_generation_attempts_total{outcome=~".*ERROR\|EXHAUSTED"}`, `documents_failed_total{reason}` | Attempt failed / retries exhausted / document marked FAILED |
| **GENERATED (completed PDF)** | **`pdf_documents_completed_total{type}`** | **The authoritative completed-PDF metric.** Incremented only when the guarded `UPDATE … SET document_status='GENERATED' WHERE document_status <> 'GENERATED'` matched one row, i.e. after render, write-once storage with SHA-256 verification, and the committed DB record. A duplicate job, a retry or a reconciliation of an already-GENERATED document is never counted. |

`documents_generated_total{type}` (pre-existing) is kept for continuity. It also counts workflow runs that only reconciled an already-GENERATED document, so it can overcount. Use `pdf_documents_completed_total` for throughput.

**Completed PDFs/minute** = Σ over worker processes of Δ`pdf_documents_completed_total` per minute.

### 2.3 Metric catalogue

New in Phase 1 are marked ★. Process: A = API, W = worker.

| Requirement | Metric | Type | Labels (closed sets) | Process | Definition |
|---|---|---|---|---|---|
| Events accepted | ★ `invoice_events_accepted_total` | counter | `type` ∈ {INVOICE_REQUEST, CREDIT_NOTE_REQUEST} | A | New event committed together with its outbox row. Idempotent replays and duplicates are excluded. Admin-issued documents do not pass through events. |
| Issuance succeeded/failed | ★ `event_issuance_total` | counter | `type` as above; `outcome` ∈ {ISSUED, FAILED, ALREADY_DONE, TRANSIENT_ERROR} | W | One per processing attempt. `FAILED` = business failure, or final attempt of a transient error. `TRANSIENT_ERROR` = will be retried. |
| | `invoices_issued_total` (existing) | counter | none | W | Committed app invoices |
| | `invoice_events_failed_total` (existing) | counter | `code` (AppError codes) | W | Events ended FAILED |
| PDF jobs queued | ★ `outbox_published_total` | counter | `kind` ∈ {PROCESS_EVENT, RENDER_PDF, SEND_CALLBACK} | W | Publish accepted by Redis (see §2.2 about de-duplication) |
| PDF jobs started | ★ `jobs_started_total` | counter | `queue` ∈ {invoice, pdf, callback} | W | BullMQ `active` event |
| Render started/completed | ★ `pdf_renders_started_total` | counter | none | W | A render slot was acquired (Puppeteer renderer only) |
| | ★ `pdf_renders_completed_total` | counter | `outcome` ∈ {ok, error} | W | Render returned or threw (timeouts and crashes are `error`) |
| | ★ `pdf_renders_rejected_total` | counter | `reason` ∈ {busy} | W | `PdfRendererBusyError`. Unreachable with today's coupling (§3.4). |
| PDF generation succeeded/failed | ★ `pdf_generation_attempts_total` | counter | `outcome` ∈ {GENERATED, ALREADY_DONE, NOT_FOUND, TRANSIENT_ERROR, PERMANENT_ERROR, EXHAUSTED} | W | One per pdf job attempt |
| | ★ `pdf_documents_completed_total` | counter | `type` ∈ {invoice, credit_note} | W | See §2.2 |
| S3 upload succeeded/failed | ★ `s3_put_total` | counter | `object` ∈ {pdf, asset}; `outcome` ∈ {created, existing_verified, error, hash_mismatch} | W, A | One per `putOnce`. `existing_verified` = 412 followed by a matching hash. Filesystem storage (local only) is not counted. |
| Callback delivery | `callback_attempts_total` (existing) | counter | `outcome` ∈ {DELIVERED, RETRY, FAILED} | W | `FAILED` = final attempt |
| Queue waiting/active/delayed/failed | `queue_jobs` (existing) | gauge | `queue`; `state` ∈ {waiting, active, delayed, failed, prioritized} | W | `getJobCounts` once per metrics interval |
| Queue waiting age | `queue_oldest_waiting_age_s` (existing) | gauge | `queue` | W | Age of the oldest job in `waiting` |
| PDF render duration | `pdf_render_ms` (existing) | histogram | `outcome` ∈ {ok, error} | W | Chromium time after slot and browser acquisition |
| | `pdf_render_wait_ms` (existing) | histogram | none | W | Wait for a render slot |
| S3 upload duration | `s3_put_ms` (existing) | histogram | `outcome` ∈ {created, error} | W | PUT including SDK retries |
| End-to-end time | ★ `document_accept_to_generated_ms` | histogram | `type` | W | `integration_event.created_at` → first GENERATED transition. Event-driven documents only. |
| | ★ `document_issue_to_generated_ms` | histogram | `type` | W | `issued_at` → first GENERATED transition. All documents, including admin-issued. |
| | `invoice_accept_to_done_ms` (existing) | histogram | none | W | Event accepted → issuance finished |
| Issuance transaction duration | `db_tx_ms{name="issue_invoice"}` (existing) | histogram | `name`, `outcome` ∈ {commit, rollback} | W | Whole issuing transaction |
| Series lock wait / hold | `series_lock_wait_ms` / `series_lock_hold_ms` (existing) | histogram | `doc` ∈ {INVOICE, CREDIT_NOTE} | W | Wait for `FOR UPDATE`; grant → commit acknowledged (app-invoice path only) |
| Memory / event loop | `process_rss_bytes`, `process_heap_used_bytes`, `event_loop_lag_p99_ms`, `event_loop_lag_max_ms`, `process_cpu_percent` (existing) | gauge | none | A, W | Sampled per interval |
| Metric sample skipped | ★ `metrics_sample_skipped_total` | counter | `metric` (constant) | W | The post-commit event lookup for the end-to-end sample failed. The job is not affected. |

### 2.4 Known limitations of these metrics (documented instead of approximated)

1. **The end-to-end clock spans two machines.** `integration_event.created_at` and `issued_at` come from the PostgreSQL server clock (`now()`), while the end point is the worker clock. Skew shifts the values. The pre-existing `invoice_accept_to_done_ms` has the same property.
2. **The end-to-end sample costs one primary-key read** (`integration_event` by id) after the GENERATED commit, only on the first transition. It is outside every transaction, and a failure only skips the sample.
3. **Render counters cover `PuppeteerPdfRenderer` only.** The stub renderer cannot run in production or staging (`env.ts`).
4. **Pre-existing gauge queries are not cheap at scale [V].**
   - `collectWorkerGauges` runs, once per interval, `invoice.findFirst({ documentStatus: "PENDING" }, orderBy issuedAt)` and `outbox.count({ status: "PENDING" })`. There is no `document_status` index, so the first can walk the `issued_at` index far when old documents are all GENERATED.
   - `GET /api/admin/metrics` (`operationalMetrics`) also runs unindexed `invoice.count` by `document_status` and a one-hour join with percentiles.
   - Phase 1 adds no such query. Fixing these needs an index (schema change, out of scope) and is listed in §5.
5. **There are no per-replica throughput totals in one place.** Rates must be summed across log streams, or a Prometheus exporter added later (§5, P2).

---

## 3. Capacity snapshot: `GET /api/admin/capacity`

- **Access:** the existing admin router, authenticated, permission `operations:read` (same as `/api/admin/metrics`).
- **Cost:** in-process reads plus one Redis SCAN + MGET (at most 50 worker snapshots) and `getJobCounts` per queue. **No PostgreSQL query.**
- **Source of worker data:** each worker publishes its snapshot to `sb:worker:cap:<workerId>` with the existing 15 s heartbeat (one extra `SET`, TTL 45 s), and deletes it on graceful shutdown. A crashed worker disappears after at most 45 s.

| Field | Content |
|---|---|
| `api` | Process role `api` (only the replica that answered), `appEnv`, DB pool (max/open/idle/waiting + fixed timeouts), Redis client settings, S3 settings (driver, region, SSE, `assumedRole` boolean, attempts, timeouts), process memory, event-loop delay p99/max of the last metrics interval |
| `workers.items[]` | Per worker: role `worker`, `workerRef` (the random 8-character suffix only), `reportedAt`, concurrency per queue, PDF renderer (kind, max concurrent renders, max queued renders, timeout, hard deadline, renders per browser, max PDF bytes, `coupledToJobConcurrency: true`), PDF job lock duration, retry policy, outbox and recovery settings, DB pool, Redis connection status and settings, S3 settings, process memory and event-loop delay |
| `queues` | BullMQ counts per queue: waiting, active, delayed, failed, prioritized. These are queue states, not document states. |
| `retryPolicy` | Attempts and backoff per queue (from `JOB_OPTIONS`) |
| `admissionControl` | `backlogAdmissionControl: "NOT_IMPLEMENTED"`, `integrationRateLimitPerMinute` |

**Never included:** connection strings, hostnames, passwords, bucket names, role ARNs or account IDs, API keys, secrets, the full worker ID (it contains the hostname and pid). Event-loop values are `null` when `METRICS_LOG_INTERVAL_MS=0`.

---

## 4. Benchmark safety guard

`scripts/lib/benchmark-guard.ts` is the single implementation, used by every script that connects to a database, Redis or S3. **It must be the first import**: it snapshots `process.env` before `src/shared/config/env.ts` loads `.env` (`dotenv/config`) and before test setup loads `.env.test`.

| # | Requirement | Implementation |
|---|---|---|
| 1 | Explicit confirmation | `SB_BENCHMARK_CONFIRM=I_UNDERSTAND_THIS_TARGETS_A_DISPOSABLE_BENCHMARK_ENVIRONMENT`, read **only from the startup snapshot**, so a value in any dotenv file is rejected |
| 2 | Positively identified disposable DB | Exact `SB_BENCHMARK_DB_NAME` plus a read-only query confirming `COMMENT ON DATABASE <name> IS 'sync-billing-benchmark:<SB_BENCHMARK_DB_MARKER>'` (marker ≥ 16 characters). A production database never carries this comment. |
| 3 | DB host allowlist | `SB_BENCHMARK_DB_HOSTS` (`host:port`, exact, no wildcards). Multi-host URLs, `?host=/hostaddr=/port=/dbname=/service=` overrides and `PGHOST/PGHOSTADDR/PGPORT/PGDATABASE/PGSERVICE(FILE)` are refused. |
| 4 | Redis host allowlist | `SB_BENCHMARK_REDIS_HOSTS` (`host:port`, exact) |
| 5 | S3 bucket and region allowlists | `SB_BENCHMARK_S3_BUCKETS`, `SB_BENCHMARK_S3_REGIONS`. `SB_BENCHMARK_S3_ROLE_ARNS` is required whenever `S3_ROLE_ARN` is set. `AWS_ENDPOINT_URL(_S3)` is refused. |
| 6 | Missing, ambiguous or inconsistent → refuse | Missing or empty allowlists, unparsable URLs, `APP_ENV`/`NODE_ENV` ∈ {production, prod, staging, stage}, `DATABASE_URL`/`REDIS_URL` different from the benchmark target (these are what `loadEnv()` and spawned API/worker processes use) |
| 7 | A name containing "test" is not proof | The old checks are removed, and a `*_test` database without the marker is refused **[T]** |
| 8 | No silent fallback | Values from `.env` that do not match the explicit allowlists and declared names are refused. The confirmation cannot come from a file. |
| 9 | Print the resolved target | `[benchmark-guard] <script>: target verified` with host:port/name, Redis host:port/db, S3 bucket/region and whether a role is used. Never credentials or full URLs. |
| 10 | Before any write or high-volume operation | See the table below |

| Script | Targets | Guard placement |
|---|---|---|
| `perf/s3-perf.ts` | S3 | Synchronous guard at module load, after `loadEnv()` and **before** `createS3ClientFromEnv` (no S3 client exists before it) |
| `bench-series.ts`, `bench-numbering.ts` | DB (truncates) | First statement of `main()`, before `createPrisma`/`resetDb` |
| `memory/api-harness.ts` | DB + Redis (+ spawned worker) | First statement of `main()`, before `testDb`, `resetDb` and `createRedis` |
| `e2e/run-e2e.ts` | DB + Redis (+ spawned API/workers) | First statement of `main()`, before `createPrisma`, `resetDb` and `obliterate`. The Redis port-6379 refusal is kept as an extra check. |
| `e2e/reconcile.ts` (standalone) | DB (read) | Before `createPrisma` |
| `memory/pdf-harness.ts`, `samples/render-invoice-samples.ts` | none (fake S3, local files) | Not needed |
| `migrate.ts`, `seed.ts`, `reset-admin-password.ts` | `DATABASE_URL` | Not benchmarks; unchanged (operator tools) |

**Operator setup for a disposable benchmark database (not performed in this phase):**

```sql
COMMENT ON DATABASE sb_bench IS 'sync-billing-benchmark:<your-16+-char-token>';
```

Then, in the launching shell, set `SB_BENCHMARK_CONFIRM`, `SB_BENCHMARK_DB_HOSTS`, `SB_BENCHMARK_DB_NAME`, `SB_BENCHMARK_DB_MARKER`, `SB_BENCHMARK_REDIS_HOSTS` and the S3 allowlists as needed.

**Note:** five of these scripts still import the deleted `tests/` helpers (`tests/setup-env`, `tests/helpers/db`, `tests/helpers/client-signing`), so they **cannot run until the tests are restored** (Phase 0, R1). `s3-perf.ts` does not depend on them. The historic helpers (`git show 1242c20:tests/helpers/db.ts`) create the Prisma client lazily, so nothing connects before the guard once they are restored **[V]**.

---

## 5. Verified architectural constraints

### 5.1 Facts verified from source [V]

1. **Numbering capacity.**
   - There is one shared series per (supplier, document type, FY), and production prefix `EFIQ/<fy>/` is pinned (`env.ts`).
   - New series take column defaults, pad 5 and max 99,999 (`series.repository.ts`).
   - `sb_series_guard` forbids changing `pad_width`, so **FY 2026-27 is capped at 99,999 invoices.**
   - `prefix length + pad_width ≤ 16` (CHECK) allows at most 6 digits with `EFIQ/2627/`.
   - A pre-created series row wins over `ON CONFLICT DO NOTHING`, so FY 2027-28 can be created wider as a data operation.
   - The gauge `series_numbers_remaining{doc}` already reports headroom.
2. **Global series-lock bottleneck.** Every app invoice takes `FOR UPDATE` on that one series row (`lockSeries`) and holds it through at least 9 post-lock round trips until commit. `series_lock_hold_ms` measures grant → commit acknowledged.
3. **Worker/render coupling.** `WORKER_PDF_CONCURRENCY` sets both the BullMQ pdf concurrency (`worker.ts`) and `maxConcurrentRenders` (`bootstrap.ts`). A job holds its slot through the DB read, branding GETs, render, S3 PUT and DB record, while Chromium is used only during render. The capacity snapshot reports `coupledToJobConcurrency: true`.
4. **`PdfRendererBusyError`.** It is unreachable today, because jobs never exceed render slots, so `PDF_RENDER_QUEUE_MAX` is never used. Once concurrency is decoupled it becomes reachable, and it is rethrown by `pdf.processor.ts` like any transient error, so it **consumes a BullMQ attempt** (6 for pdf), and the final attempt marks the document FAILED. Now counted by `pdf_renders_rejected_total{reason="busy"}`.
5. **BullMQ lock renewal and stalls.**
   - The lock is renewed every `lockDuration/2` while the job runs (BullMQ 6.7.10), so long renders do not stall.
   - Stalls come only from a blocked event loop, a process kill or a Redis outage longer than the lock.
   - Defaults: `maxStalledCount 1`, `stalledInterval 30 s`.
   - A job that stalls twice is failed by BullMQ outside the processor, and its document stays PENDING until the recovery sweep (`RECOVERY_STUCK_DOCUMENT_MS`, default 30 min).
6. **Outbox dispatch and recovery.**
   - Claim: `SKIP LOCKED` with a lease of `OUTBOX_LEASE_SECONDS`.
   - Publish: sequential publishes with jobId = outbox id; after the first Redis error the rest of the batch is released with backoff.
   - `drainOutbox` runs up to 20 batches per poll, and every worker process runs a dispatcher.
   - Recovery `requeue` inserts a *new* outbox row, so a backlog older than the stuck threshold gets duplicate jobs (processors are idempotent).
   - Each app invoice creates four outbox rows.
7. **No backlog-based admission control.** Ingestion is limited only by `INTEGRATION_RATE_LIMIT_PER_MIN` (default 600/min per integration) and the pre-auth limiter. Nothing checks queue depth or outbox lag before accepting.
8. **DB pool.**
   - Per process: `DB_POOL_MAX` (default 10, max 100).
   - Timeouts: `connectionTimeout 5 s`, `statement_timeout 15 s`, `idle_in_transaction_session_timeout 30 s`, `idleTimeout 30 s`.
   - The issuing transaction has a 15 s timeout with `lock_timeout 5 s`.
   - The pool is now reported in the capacity snapshot and the `db_pool_*` gauges.
9. **S3 upload.**
   - Every upload is write-once: `PutObject` with `If-None-Match: *` and `ChecksumSHA256`, SSE, and `S3_MAX_ATTEMPTS` (default 3) attempts with connect and request timeouts.
   - On a 412 the stored object is HEAD/GET-hashed and must match, otherwise `DocumentConsistencyError` (permanent).
   - Branding images are read again from S3 for every PDF (`snapshotImages`, up to 3 GETs), with no cache.
10. **Outbox retention.** No code deletes DISPATCHED outbox rows, so the table grows by four rows per invoice indefinitely.
11. **Metrics.** See §2: existing metrics are listed and new ones are marked ★.
12. **Region placement.** Railway API and worker run in `asia-southeast1` (Singapore); `AWS_REGION` defaults to `ap-south-1` (Mumbai) (configuration [V]).

### 5.2 Estimates and recommendations (not facts)

- **[E]** Exhaustion at 50/s is about 33 minutes for a 5-digit series and about 5.6 hours for 6 digits.
- **[E]** Per-process PDF throughput is about `WORKER_PDF_CONCURRENCY / T_job`. `T_job` includes all network latency while the slot is held, so cross-region S3 directly lowers throughput. The value of `T_job` in production is **[U]** and is exactly what `pdf_render_ms`, `s3_put_ms` and `document_issue_to_generated_ms` now measure.
- **[E]** The series ceiling is `1 / T_hold`. `T_hold` in production is **[U]**; measure it with `series_lock_hold_ms`.

### 5.3 Remaining unverified assumptions

- **[U]** Region and placement of PostgreSQL and Redis, and the RTT between them, the workers and S3.
- **[A]** Redis runs with `maxmemory-policy noeviction`. This is stated in a code comment but not verified on the instance.
- **[U]** Whether S3 Object Lock or default retention is enabled on the production bucket.
- **[A]** Whether BullMQ `DelayedError` keeps `attemptsMade` unchanged. This needs a test before it is relied on in §6.
- **[U]** Every throughput figure in earlier briefs (310 PDFs/min/worker, 1,440–1,666 invoices/min, 62–78 req/s). No stored results exist.
- **[U]** Whether the restored tests (55 files at `1242c20`) pass against current source. They were not restored or run in this phase.

---

## 6. Next implementation blockers (Phase 2 and later; not implemented)

Ordered by what blocks the 50/s target soonest. Every item preserves gapless numbering, BigInt GST, immutable snapshots, idempotency, the transactional outbox, write-once S3 and append-only audit.

| Priority | Item | Why | Direction (needs decision where noted) |
|---|---|---|---|
| **P0** | **Numbering capacity** | 99,999 per FY ends in about 33 min at target | **Decision D1 (legal/compliance):** GST allows multiple series as long as each is consecutive, unique per FY and ≤ 16 characters. Options: (a) pre-create the FY 2027-28 series at pad 6 (999,999); (b) shorten the brand segment to allow 8 digits; (c) multiple independent series (below). Note that 999,999 still lasts only about 5.6 h at 50/s, so sustained 50/s for a year needs either (c) or a duty cycle well below 100 %. |
| **P0** | **Multiple independent series** | One row lock serializes all issuance | Shard by a stable stream key, for example one series per integration or N numbered streams `EFIQ/A/2627/…`, each separately gapless. Requires changing the `(supplier, type, fy)` unique key, a prefix per stream, a deterministic stream choice, and reconciliation and reporting per series. Schema change plus compliance sign-off (D1/D2). |
| **P0** | **Restore and run tests** (R1) | Concurrency and numbering invariants must be proven before any numbering or lock change | `git checkout 1242c20 -- tests`, then run against a marked benchmark database. Needs approval. |
| **P1** | **Shorter series-lock transaction** | `T_hold` bounds per-series rate | Measure first (`series_lock_hold_ms`, `db_tx_ms{issue_invoice}`, `pg_stat_statements`). Then move the event update and RENDER_PDF outbox insert before the lock (2 of ≥ 9 round trips); callbacks and audit embed the number and must stay after it. Fusing statements into one CTE gains more but carries more integrity risk. |
| **P1** | **Decouple job and render concurrency** | Chromium sits idle during the DB and S3 parts of a job | New `PDF_RENDER_CONCURRENCY`, separate from `WORKER_PDF_CONCURRENCY`; raise job slots only, keep render slots per vCPU. Requires the backpressure item below first. |
| **P1** | **Backpressure without burning attempts** | Busy rejections would consume pdf attempts and fail documents | When the renderer is saturated, call `job.moveToDelayed(…)` and throw `DelayedError`. Verify that `attemptsMade` is unchanged by test before relying on it. Alternatively size the queue bound so render waits happen in-process. |
| **P1** | **Backlog-based admission control** | Nothing stops ingestion when queues or outbox lag | Using one cheap cached reading per API replica (for example outbox lag, or `sb-invoice` waiting count every few seconds), return 503 with `Retry-After` above a threshold. Safe for correctness: a rejected request creates nothing, and a retry with the same idempotency key is deduplicated. Whether each integration retries on 503 is **[U]** and must be confirmed per client. |
| **P1** | **Region co-location** | Every S3 and DB round trip is inside the job slot and series lock | Verify placement (§5.3), then put API, workers, PostgreSQL, Redis and S3 (or an S3 bucket in the workers' region) together. Decision D3. |
| **P2** | **Branding asset cache** | Up to 3 S3 GETs per PDF | Assets are content-addressed and write-once, so an in-process LRU keyed by SHA-256 (bounded bytes) is correct by construction. |
| **P2** | **Missing indexes** | `document_status` scans in gauges and admin metrics | Partial index `invoice(issued_at) WHERE document_status = 'PENDING'`, and the same on `credit_note`. Migration with `CREATE INDEX CONCURRENTLY`. |
| **P2** | **Outbox retention** | Unbounded table growth slows claims and vacuum | Batched deletion of DISPATCHED rows older than N days (no FK references outbox). Also make the recovery requeue reuse or skip when a PENDING row already exists for the aggregate. |
| **P2** | **Redis memory and eviction** | BullMQ requires `noeviction`; retention caps are by count (50,000 completed per queue is about 17 min of PDF jobs at 50/s) | Verify `maxmemory-policy` and `maxmemory` on the instance; alert on `used_memory`; revisit `removeOnComplete` counts. |
| **P2** | **Metrics export** | Log-line metrics need summing across streams | Optional Prometheus `/metrics` on a private port, reusing the same registry |
| **P3** | **Stall handling** | A job that stalls twice leaves its document PENDING for 30 min | Lower `RECOVERY_STUCK_DOCUMENT_MS` or handle the `failed` event for stalled jobs. Validate with failure injection. |

**Recommended Phase 2 order:**

1. Approve and restore the tests (R1), and run them against a marked benchmark database.
2. Settle D1–D3 (numbering capacity, multi-series, region).
3. Run a **baseline benchmark on production-like staging**, with the guard and the new metrics, to obtain the real `T_job`, `T_hold`, S3 latency and per-replica PDF rate.
4. Then implement, in order: multi-series numbering, backpressure via `DelayedError` with decoupled render concurrency, admission control, and the branding cache.

Decide each step from measured data, not from the estimates in §5.2.

---

## 7. Verification performed in this phase

| Check | Result |
|---|---|
| `npx tsc --noEmit -p tsconfig.json` | 18 errors, **identical to the pre-change baseline**: all are missing `tests/` modules (deleted in `ca75a80`) and the implicit-any errors that follow from them in `scripts/samples/render-invoice-samples.ts`. No new errors. |
| `npm run lint` (`prettier --check`; there is no ESLint configuration) | 11 warnings, all in files that were already unformatted at HEAD. All new files and all changed files that were clean at HEAD pass. Changed lines in the pre-unformatted files are not among the flagged lines. |
| Guard refusal matrix (29 cases, no connections) [T] | Accepts only the fully declared target. Refuses: missing, wrong or dotenv-only confirmation; production/staging env names; `*_test` name not equal to the declared name; unlisted host or port; missing or wildcard allowlists; short marker; `?host=` override; multi-host URL; `PGHOST`; inconsistent `DATABASE_URL`/`REDIS_URL`; invalid URL or scheme; unlisted Redis; unlisted bucket, region or role; role without allowlist; custom S3 endpoint. Refusal messages never contained the password. |
| DB marker check against the local disposable PostgreSQL (port 55491, read-only query) [T] | An unmarked database named `sync_billing_test` is **refused**, and a name mismatch is refused. The accepting path (marked database) was **not** exercised, because adding the comment would modify a database. |
| Capacity snapshot with in-memory KV and fake queues [T] | Built successfully. Contains no password, Redis password, bucket name, account ID, hostnames, full worker ID, JWT secret or integration key. Unreadable snapshots are counted and skipped. A failing queue count gives `null`. |
| Label cardinality review [V] | Every new label value comes from a closed enum (§2.3). |

**Not performed:**

- No test suite was run (tests are absent).
- No benchmark, load test or S3 run.
- No migration, deploy, commit or stage.
- The new counters were not observed in a running worker or API process.
- `GET /api/admin/capacity` was not called over HTTP.
- The guarded scripts were not executed end to end (five of them cannot start without the deleted test helpers, and `s3-perf.ts` was deliberately not run).
