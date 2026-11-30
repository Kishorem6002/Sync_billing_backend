# Implementation Progress: EFIQ Sync Billing

These are handoff notes for a fresh session. Read this file first, then:
1. `requirement-traceability-matrix.md`: the assumption register (Part A), statuses (Part B) and contradictions (Part C).
2. `production-readiness-report.md`
3. `architecture-decisions.md`
4. `requirements-analysis.md`

## Current state (2026-11-30, after the assumption review)

- **Code.** On 2026-11-30 the user said "start all the stages", so code for Stages 1 to 16 was written in one pass. After that, the user asked for a review of the assumptions and said **not to start Stage 2**. No code has changed since. Nothing new has been started.
  - **Contradiction to resolve with the user:** code for the later stages already exists. The user's "Stage 2" instruction needs a decision on whether that code is kept as an unapproved draft or rolled back.
- **Assumptions are not approvals.** B-01 to B-08 are **ASSUMED** and have **not** been approved by anyone. The gating rule in the matrix applies:
  - Rows that depend on B-04, B-05, B-06 or B-07 are **BLOCKED**.
  - Rows that depend on B-01, B-02, B-03 or B-08 are at most **PARTIALLY IMPLEMENTED**.
  - B-09 is **BLOCKED**. B-10 is **DEFERRED**: reconciliation is excluded from the initial release.
- **Production effect:** no statutory invoice or credit note may be issued in production until B-04, B-05, B-06 and B-07 are approved. That means invoice issuance, reserved-number use, credit notes and FY numbering are all blocked.
- **Build and tests:**
  - `tsc --noEmit`, `prettier --check` and `npm run build` are all clean.
  - 42 out of 42 unit and security tests pass locally.
  - The PostgreSQL suites have **never run**, because `.env.test` is missing.
  - The Redis suite is **unavailable locally** (B-11).

## Assumption register summary (details in matrix Part A)

| Blocker | State | Reversibility | Approver |
|---|---|---|---|
| B-01/B-02 exposure and callbacks | ASSUMED | Reversible (flags, URLs) | CTO / infrastructure owner |
| B-03 secret storage | ASSUMED | Reversible, but needs a re-encryption migration | Security owner / CTO |
| B-04 GST rules | ASSUMED, gates BLOCKED | **Difficult** (issued invoices are frozen) | CA + head of finance |
| B-05 credit notes | ASSUMED, gates BLOCKED | **Difficult** | CA + finance; app owners for intake |
| B-06 reservation lifecycle | ASSUMED, gates BLOCKED | **Difficult** once numbers are voided or used | Finance + CA |
| B-07 invoice date / FY | ASSUMED, gates BLOCKED | **Difficult** | CA + finance |
| B-08 duplicate sale / amount check | ASSUMED | Reversible | Each app's business owner + finance |
| B-09 supplier details / template | BLOCKED | n/a | Finance + CA |
| B-10 settlement reconciliation | DEFERRED (out of the initial release) | n/a | Finance |
| B-11 Redis in tests | CI only; **local unavailable** | n/a | n/a |

## B-11: Redis test configuration

- **CI (`.github/workflows/backend-ci.yml`):**
  - Redis: service `redis:7`, port `6379:6379`, health check `redis-cli ping` every 5 s with 10 retries, and `TEST_REDIS_URL=redis://localhost:6379`.
  - Postgres: `postgres:17`, with `TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/sync_billing_test`. These are CI-only throwaway credentials.
- **Local:** this machine has no Redis, Docker or WSL.
  - `tests/integration/queue.redis.test.ts` is skipped. It covers BullMQ jobId de-duplication and the atomicity of the nonce and rate-limit window.
  - The other suites use `MemoryKeyValueStore`. That does not exercise ioredis connection settings or real Redis atomicity.
  - CI has not run yet, so this coverage has never executed.

## Findings recorded, not fixed (no code changes in this review)

- **F-1:** the API binds to `::`. Dual-stack behaviour on Railway has not been confirmed.
- **F-2:** ioredis and BullMQ connections lack `family: 0`. They can fail to reach `redis.railway.internal` in a legacy IPv6-only Railway environment, meaning one created before 2025-10-16.
- **F-3:** the callback address check allows private IPv6 for `*.railway.internal`. Railway's private address ranges are not documented, so this has not been tested.
- **F-4:** Railway does not document whether private networking is available during `preDeployCommand`, which runs `prisma migrate deploy` over the private `DATABASE_URL`.
- **Encryption-key rotation (B-03):** not implemented. Only one key and one envelope version (`v1`) are supported. Changing `INTEGRATION_SECRET_KEY` breaks every integration.
- **Contradictions X-01 to X-10** are in matrix Part C. X-01: the ADR document words unapproved proposals as adopted. It was not edited, because only the matrix and this file were in scope.

## Stage log

| Stage | Code state | Approval state |
|---|---|---|
| 0 Audit | DONE | Delivered; blockers open |
| 1 to 16 | Written in one pass on 2026-11-30 (see the previous revision of this file and the matrix) | **Not approved.** Rows depending on ASSUMED blockers are gated as described above. Stage 2 must not start until the user says so. |

## Next steps (each needs the user's go-ahead)

1. Get the user's decision on the existing code for later stages (see the contradiction above). Also decide whether to fix X-01 in the ADR document.
2. Get approvals or answers for B-01 to B-08 from the approvers listed above. Record the approver, the date and the evidence in matrix Part A.
3. Create `.env.test` and run `npm run test:db`. Push the code to get CI running, which also covers Redis.
4. When code work is allowed again: fix F-2, add the encryption keyring (B-03), and migrate the Railway config before 2027-01-01.
