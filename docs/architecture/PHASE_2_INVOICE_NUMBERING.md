# Sync Billing: Phase 2 invoice numbering

Date: 2026-12-02 · Scope: `backend/` · Migration `20261207000000_numbering_six_digit_streams` (written, **not applied** to any real environment)

## Format

`<BRAND>/<FY>/<seq>`, where `seq` is printed with a **minimum width of 5** and a **maximum of 6 digits**:

`EFIQ/2627/00001` … `EFIQ/2627/00042` … `EFIQ/2627/99999` → `EFIQ/2627/100000` … `EFIQ/2627/999999`

- The longest number is 16 characters.
- No stream letters, random suffixes, truncation or wrapping.

## Restrictions found and what happened to them

| Restriction (where) | Decision |
|---|---|
| `max_number < 10 ^ pad_width` (`integrity` migration) | **Removed.** Replaced by `max_number BETWEEN 1 AND 999999`. |
| `max_number DEFAULT 99999` (init migration, `schema.prisma`) | **Removed.** Default is 999999, and the allocator now creates series with explicit values. |
| `char_length(prefix) + pad_width <= 16` (only valid for fixed-width numbers) | **Strengthened, 16 kept.** `char_length(prefix) + greatest(pad_width, digits(max_number)) <= 16`, plus `char_length(number) <= 16` on `invoice` and `credit_note`. |
| `pad_width BETWEEN 1 AND 10` | **Tightened** to `pad_width = 5` (minimum width). |
| `pad_width` frozen by `sb_series_guard` | **Kept.** The guard now also freezes `stream` and `start_number` and forbids lowering `max_number`. |
| Counter forward-only (`sb_series_guard`) | **Kept.** Added `start_number <= next_number <= max_number + 1`, so the counter can never wrap. |
| `invoice_series_prefix_key` (one series per prefix) | **Replaced** by exclusion constraints: no overlapping ranges per prefix, and a single supplier per prefix. |
| `UNIQUE (supplier, type, fy)` | **Replaced** by `UNIQUE (supplier, type, fy, stream)`. |
| `invoice.number` / `credit_note.number` unique, `(series_id, seq)` unique | **Kept.** |
| `lpad` truncation risk (SQL) | **Guarded.** `sb_format_document_number` pads only shorter values. A new insert trigger requires the number to equal prefix + minimum-width seq, inside the series range and of the right document type. |
| Env brand `^[A-Z0-9]{1,8}$` (allowed prefixes that cannot fit 16 characters) | **Tightened** to `{1,4}`, so every brand fits 6 digits. Production `EFIQ` (4) and `CN` are unaffected. |
| Reservation input `startNo/endNo` unbounded | Bounded to 999999. |
| `seriesRegister` assumed every series starts at 1 | Starts at `start_number`. |
| Headroom gauge assumed one series per FY | Sums the ACTIVE streams of the newest FY. |

## Series ownership and uniqueness

- **A series** is a row of `invoice_series` identified by (supplier, document type, FY, stream) and owning the range `[start_number, max_number]` of one visible prefix.
- **A prefix** belongs to exactly one supplier (`invoice_series_prefix_single_owner`) and carries its FY (`invoice_series_prefix_fy_chk`).
- **Streams of a prefix** have disjoint ranges (`invoice_series_prefix_range_no_overlap`).
- **Number uniqueness:** each document's number is derived from its series and seq (insert trigger). Two series can therefore produce the same number only with overlapping ranges, which is forbidden; `UNIQUE(number)` remains as the final backstop.
- **Invoices and credit notes** use separate prefixes (`EFIQ`, `CN`) and separate series.
- **Automatic creation** happens only for the default stream 0 of (supplier, type, FY), on first use (FY rollover), with range 1..999999. A pre-created row always wins.
- **Other streams** are never created by code; an operator must create them.
- **The flag:** they are used only when `INVOICE_MULTI_SERIES_ENABLED=true` (default **false**), and only for app-issued invoices. Credit notes and reservations always use stream 0.

## Allocation algorithm (PostgreSQL only; Redis is not involved)

1. **Claim.** `UPDATE invoice_series SET next_number = next_number + 1 WHERE <series> AND status='ACTIVE' AND next_number <= max_number RETURNING …, next_number - 1 AS seq`.
   - The statement takes the row lock (held until commit).
   - Under READ COMMITTED a waiter re-evaluates the row after the lock is released, so no two transactions read the same value.
   - Exhaustion is excluded before allocation.
   - Multi-stream mode selects the stream with `FOR UPDATE SKIP LOCKED` (lowest free stream), then waits if all are busy.
2. **Skip reservations.** One recursive statement, run after the lock is held, finds the first unreserved seq. If that lies beyond `max_number`, it throws `SERIES_EXHAUSTED` and the rollback restores the counter. Otherwise it moves the counter past the reservation.
3. **Insert.** The caller inserts the document in the same transaction, so a rollback releases the number with no gap.
4. **Slow paths:** a missing series means the default stream is created and the claim retried; all streams exhausted gives `SERIES_EXHAUSTED`; a prefix owned by another supplier gives `SERIES_CONFLICT`; repeated contention gives `SERIES_BUSY` (retryable).

**Round trips:**

| | Before the lock | With the lock held |
|---|---|---|
| Previously | `INSERT … ON CONFLICT` on every call | `SELECT FOR UPDATE`, ≥ 1 reservation probe, `UPDATE` (≥ 3) |
| Now | none | the claim `UPDATE` and one reservation statement (2) |

**Atomic update vs `FOR UPDATE`:** both serialize on the same row lock, so correctness is identical. The atomic form removes one locked round trip. It cannot skip reservations in the same statement: that statement's snapshot predates the lock wait, so the reservation check stays a separate statement.

## Concurrency guarantees (tested)

- Uniqueness and gaplessness across independent clients (separate pools, simulating API and worker replicas), including across the 99999 → 100000 boundary.
- Concurrent first use creates exactly one series.
- Rollback releases the number.
- A second supplier is refused on an owned prefix.
- Multi-stream issuance: unique numbers, each stream gapless within its own range.

## Tests

`npx vitest run --config vitest.numbering.config.mts` covers `tests/numbering/`: 1 unit file and 3 disposable-database files.

- The global setup creates random `sb_numbering_*` databases on a **local** PostgreSQL only (refuses other hosts), applies the migrations, and drops the databases afterwards.
- The old suite was **not** restored.
- **Executed (2026-12-02, local PostgreSQL 18):** 33/33 passed in 6 consecutive full runs. The last 3 runs include the final multi-stream assertion, and the last one ran after formatting. No databases were left behind.
- **Schema drift:** `prisma migrate diff` (migrations → `schema.prisma`) reports an empty migration.
- **Not executed:** the main suite (absent); tests against a pooled or remote database; load beyond 4 clients × 10 lanes; the HTTP/worker paths end to end (`issueInvoiceForEvent` and credit-note services were type-checked only, while their allocator calls are exercised directly).

## Open legal and business decisions

1. **Multi-stream approval.** Streams share the visible prefix and use disjoint ranges, for example stream 0 = 1–499999 and stream 1 = 500000–999999. Uniqueness is guaranteed, but numbers are no longer monotonic in issue time across streams. Whether this satisfies "consecutive serial number … in one or multiple series" (CGST Rule 46(b)), and how to report it in GSTR-1 Table 13 (one row per range), needs CA sign-off. Keep the flag off until then.
2. **FY 2026-27 already uses stream 0 for the full range**, so no second stream can be added this FY without overlapping. Multi-stream is practical only from FY 2027-28, by pre-creating the ranges before 1 April 2027.
3. **Capacity.** Even with 6 digits, one series holds 999,999 numbers per FY: about 5.6 hours at 50/s. Sustained 3,000 invoices/minute is not achievable for a whole year under this format, whatever the stream layout, because the visible format caps the FY at 999,999 per supplier prefix. Exceeding that needs a format decision that this phase was told not to make.
4. **Deploying the migration.** It is forward-only. Once a 6-digit number is issued it cannot be rolled back. Run it in staging first. The pre-checks abort if existing data violates the new rules.
