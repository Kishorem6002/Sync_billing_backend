# EFIQ Sync Billing: backend

This is the central GST invoicing service for EFIQ apps. It runs as one image with two processes:

- **API** (`dist/src/api/server.js`): handles signed integration requests and the admin API.
- **Worker** (`dist/src/worker/worker.js`): issues invoices, renders PDFs, sends callbacks and runs the recovery sweeps.

PostgreSQL is the source of truth, including the invoice counter. Redis holds only queues, nonces, rate limits and sessions.

Start with `docs/production-readiness-report.md` and `docs/requirement-traceability-matrix.md`.

## Local setup

```bash
npm ci
cp .env.example .env            # fill in values; never commit .env
npx prisma generate
npm run db:migrate              # prisma migrate deploy + constraint/trigger verification
npm run db:seed                 # first ADMIN user from SEED_ADMIN_* (only if none exists)
npm run build && npm run start:api      # and, in another shell: npm run start:worker
```

## The development ADMIN account (`admin@example.com`)

Development uses one ADMIN account, `admin@example.com`. The code still has both roles, ADMIN and FINANCE, but no other accounts are created during development.

**Initial setup:** `npm run db:seed` creates `admin@example.com` only if no ADMIN exists yet. It never overwrites a password, and it never creates a FINANCE account. Running it twice changes nothing.

**Resetting the password.** Run this in Windows PowerShell. You type the password twice, and it stays hidden:

```powershell
cd D:\EFIQ_SOLUTIONS\Sync_Billing\backend
npm run admin:reset-password
```

If you need to run it without the prompt (for example from a script), pass the password through an environment variable. This keeps it out of your shell history:

```powershell
$s = Read-Host "New admin password" -AsSecureString
$env:RESET_ADMIN_PASSWORD = [System.Net.NetworkCredential]::new("", $s).Password
npm run admin:reset-password
Remove-Item Env:RESET_ADMIN_PASSWORD
```

What a reset does:
- It needs a password of at least 12 characters.
- It changes only the password hash, the failed-login count and the lockout. Role and status stay as they are.
- It writes an `ADMIN_PASSWORD_RESET` audit entry.
- Sessions that are already logged in stay valid.
- There is no HTTP endpoint for password resets, on purpose.

Two PowerShell pitfalls:
- **Double quotes:** a `$` inside double quotes is expanded as a variable, so `$env:X = "Pa$$word"` stores a different password. Use single quotes.
- **`#` in `.env`:** in an unquoted value, everything from `#` onwards is treated as a comment and dropped.

**Logging in with Thunder Client:**

1. Send `POST http://localhost:8080/api/admin/auth/login`. In the **Body → JSON** tab, enter `{"email":"admin@example.com","password":"<password>"}`.
   - Don't use the Text or Form tabs, and don't override `Content-Type`. Anything that isn't `application/json` gets a `400 MALFORMED_REQUEST`.
   - You don't need an `Origin` header. If you send one, it must be `CORS_ORIGIN`.
2. A successful login returns 200 with `{ user, csrfToken }` and sets the cookie `sb_admin` (path `/api/admin`). Thunder Client stores this cookie and sends it on later requests automatically.
3. `GET http://localhost:8080/api/admin/me` returns the logged-in ADMIN.
4. Every POST, PATCH and PUT, including `POST /api/admin/auth/logout`, needs the header `X-CSRF-Token: <csrfToken from step 2>`.

Limits:
- Login is limited to 20 attempts per 5 minutes per IP address.
- After 10 wrong passwords the account locks for 15 minutes. A password reset clears the lock.

## Tests

| Command | Needs |
|---|---|
| `npm run test:unit` | nothing (unit + security) |
| `npm run test:db` | `.env.test` with `TEST_DATABASE_URL=postgresql://…/sync_billing_test` |
| BullMQ/Redis test | `TEST_REDIS_URL` (set in CI) |
| `npm run bench:numbering -- 2000 16` | same test DB (**truncates it**) |

The test database is **dropped and re-migrated** on every run. Setup refuses to run against any database whose name does not contain `test`. Concurrency tests run only against real PostgreSQL.

`npm run lint` (Prettier check) and `npm run typecheck` run in CI with the tests and a Docker build (`.github/workflows/backend-ci.yml`).

## Integration contract (summary)

The headers are `X-API-Key-ID`, `X-Timestamp`, `X-Nonce`, `X-Signature` and `Idempotency-Key`. The signature is `hex(HMAC-SHA256(secret, METHOD\nPATH?QUERY\nTS\nNONCE\nhex(sha256(rawBody))))`.

Endpoints, all under `/api/v1/integrations`:

| Method | Path | Notes |
|---|---|---|
| POST | `/test-connection` | |
| POST | `/invoices` | returns 202 |
| POST | `/credit-notes` | returns 202 |
| GET | `/transactions/:sourceTransactionId` | |
| GET | `/invoices/:id/document` | |

Callbacks carry `X-Timestamp`, `X-Signature` = `hex(HMAC-SHA256(webhookSecret, ts + "\n" + body))`, and `X-Event-Id`.

## Deploy (Railway)

- `railway.api.json`: Dockerfile build, pre-deploy `npx prisma migrate deploy`, health check `/health`, 2 replicas.
- `railway.worker.json`: restart ALWAYS.
- **Deadline:** Railway stops reading `railway.json` files on **2027-01-01**. Migrate them to `.railway/railway.ts` before then (`railway config migrate`).
- **Deploy order:** deploy the worker after the API, because the API runs the migrations.
