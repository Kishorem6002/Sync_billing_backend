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

Development uses one ADMIN account, `admin@example.com`.

**Roles.** There are exactly two portal roles, enforced by the backend (database enum, `POST /api/admin/users` validation, and a per-route permission on every `/api/admin/*` route):

- `ADMIN`: full access (integrations and API keys, users and roles, suppliers and products, series, reservations, invoices, cancellations and credit notes, events, callbacks, audit, metrics).
- `FINANCE`: revenue analytics and read access to generated invoices only: `GET /me`, `GET /invoices` (filters, including `from`/`to` invoice dates), `GET /invoices/:id`, `GET /invoices/:id/history`, the invoice and credit-note PDF links, and `GET /analytics/revenue`. Everything else returns 403 and is audited as `ACCESS_DENIED`.

The permission matrix lives in `src/modules/auth/permissions.ts`; routes are denied unless they declare a permission the caller's role holds. FINANCE has no permission to cancel, credit, regenerate or replay anything: granting one is a business decision, made by adding it to `FINANCE_PERMISSIONS` with written approval.

`POST /api/admin/users` requires an explicit `role` (`ADMIN` or `FINANCE`; there is no default). `POST /api/admin/users/:id/role` (ADMIN only) changes a role; nobody can change their own role, and the change revokes all of the target's sessions immediately. The role in the access token must match the database role on every request. Integrations are not portal users; they keep API-key + HMAC authentication.

**Password policy.** Every admin password (seed, `POST /api/admin/users`, reset) must be 8 to 256 characters. Passwords are hashed with scrypt and are never stored, logged or echoed.

**Initial setup:** `npm run db:seed` creates `admin@example.com` only if no ADMIN exists yet. It never overwrites a password and never creates a second account. `SEED_ADMIN_PASSWORD` must be at least 8 characters; there is no default. Running it twice changes nothing.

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
- It needs a password of at least 8 characters (at most 256).
- It changes only the password hash, the failed-login count and the lockout. Role and status stay as they are.
- It writes an `ADMIN_PASSWORD_RESET` audit entry.
- It revokes every refresh-token family of the account, so every logged-in browser is signed out immediately (access tokens are checked against their family on each request).
- There is no HTTP endpoint for password resets, on purpose.

Two PowerShell pitfalls:
- **Double quotes:** a `$` inside double quotes is expanded as a variable, so `$env:X = "Pa$$word"` stores a different password. Use single quotes.
- **`#` in `.env`:** in an unquoted value, everything from `#` onwards is treated as a comment and dropped.

**Logging in with Thunder Client:**

1. Send `POST http://localhost:8080/api/admin/auth/login`. In the **Body → JSON** tab, enter `{"email":"admin@example.com","password":"<password>"}`.
   - Don't use the Text or Form tabs, and don't override `Content-Type`. Anything that isn't `application/json` gets a `400 MALFORMED_REQUEST`.
   - You don't need an `Origin` header. If you send one, it must be `CORS_ORIGIN`.
2. A successful login returns 200 with `{ user, csrfToken, accessTokenExpiresAt, refreshTokenExpiresAt }` and sets two HttpOnly cookies: `sb_at` (access token, path `/api/admin`) and `sb_rt` (refresh token, path `/api/admin/auth`). Thunder Client stores them and sends them automatically. The tokens never appear in the JSON body.
3. `GET http://localhost:8080/api/admin/me` returns the logged-in ADMIN and the CSRF token.
4. Every POST, PATCH and PUT needs the header `X-CSRF-Token: <csrfToken from step 2>`, including `POST /api/admin/auth/logout`.
5. After 15 minutes the access token expires and admin routes return `401`. Send `POST http://localhost:8080/api/admin/auth/refresh` (no body, no CSRF header) to get new cookies.

Limits:
- Login is limited to 20 attempts per 5 minutes per IP address, refresh to 60.
- After 10 wrong passwords the account locks for 15 minutes. A password reset clears the lock.

## Admin authentication (JWT)

The admin portal uses two JWTs in HttpOnly cookies. There are no server-side sessions.

| | Access token | Refresh token |
|---|---|---|
| Cookie | `sb_at`, path `/api/admin` | `sb_rt`, path `/api/admin/auth` |
| Lifetime | `JWT_ACCESS_TTL`, at most 900 s | `JWT_REFRESH_TTL`, default 7 days. This is the **absolute** length of one login: rotation keeps the original expiry. |
| Signing | HS256 with `JWT_ACCESS_SECRET` | HS256 with a separate `JWT_REFRESH_SECRET` |
| Claims | `sub iss aud iat exp jti role=ADMIN|FINANCE fam token_use=access` | `sub iss aud iat exp jti fam token_use=refresh` |
| Stored server-side | nothing | a SHA-256 hash in `admin_refresh_token` (never the JWT) |

Both cookies are `HttpOnly; SameSite=Strict`, are `Secure` when `NODE_ENV=production`, and are host-only (no `Domain`) on `PUBLIC_HOST`. `ADMIN_AUTH_COOKIE_DOMAIN` is refused at startup when `NODE_ENV=production`. Tokens are never sent in JSON, URLs or the `Authorization` header.

**Deployment domains.** The portal and the API must be the **same site** (same registrable domain). Only then does the browser attach `SameSite=Strict` cookies to the portal's credentialed `fetch` to the API. Startup validation enforces this when `NODE_ENV=production`:

| Environment | Portal (`CORS_ORIGIN`) | API (`PUBLIC_HOST`) | `NODE_ENV` / `APP_ENV` |
|---|---|---|---|
| Production | `https://billing-admin.efiqone.com` | `billing.efiqone.com` | `production` / `production` |
| Staging | `https://staging-admin.efiqone.com` | `staging-billing.efiqone.com` | `production` / `staging` |

`CORS_ORIGIN` must be an exact origin (https, no path, no trailing slash, no wildcard). A portal served from a Netlify preview (`*.netlify.app`) is a different site from `efiqone.com`. It cannot use these cookies and is rejected as `CORS_ORIGIN`. Staging and production must use different `JWT_*` secrets, issuer and audience.

**Every request** to a protected route verifies the access JWT: fixed algorithm, signature, `iss`, `aud`, `exp`, the required claims and a known `role`. It then checks in PostgreSQL that the user is still `ACTIVE`, that the token family (`fam`) is not revoked, and that the token's role equals the database role. So logout, password reset, disabling an account, a role change and reuse detection all take effect immediately, without waiting 15 minutes.

**Refresh** (`POST /api/admin/auth/refresh`) works like this:
- It atomically claims the presented refresh token with a single conditional `UPDATE`, then issues a new refresh and access token in the same family.
- Presenting a token that was already rotated is treated as theft. The whole family is revoked and `ADMIN_REFRESH_TOKEN_REUSE_DETECTED` is audited.
- **Concurrency grace** (`JWT_REFRESH_REUSE_GRACE_SECONDS`, default 10, 0 = off) is the one exception. If the presented token is the **immediate predecessor** of the family's current token, was rotated at most that many seconds ago, and the current token is still active, the response carries **the same current refresh token** with no revocation. A fresh access token is still minted. This is audited as `ADMIN_REFRESH_TOKEN_GRACE_REUSE`. It covers concurrent refreshes (tabs, replicas) and a retry after a lost response. No new branch is ever created. See ADR-34 for the security trade-off.
- A refresh that fails for a non-authentication reason (5xx) leaves the cookies in place, so it can be retried.

**CSRF:** `csrfToken = HMAC(key derived from JWT_ACCESS_SECRET, family id)`. It is returned by login, refresh and `/me`, and must be echoed in `X-CSRF-Token` on every state-changing request. A foreign `Origin` is rejected on every POST, PATCH and PUT.

**Origin on login, refresh and logout:** these three cookie-authenticated endpoints require an `Origin` header exactly equal to `CORS_ORIGIN`. A **missing** Origin or `Origin: null` is rejected with 403 `CSRF_INVALID`. Browsers always send Origin on these requests. API tools (Thunder Client, curl) must add `Origin: <CORS_ORIGIN>` themselves. That header is not a credential (they still need the password or refresh cookie), so no separate non-browser authentication path exists or is needed. Integrations use HMAC on `/api/v1/integrations/*`, and password resets use the CLI.

**Logout** (`POST /api/admin/auth/logout`) revokes the current family and clears both cookies. It needs the CSRF token whenever there is a session to revoke, and it still works after the access token has expired. Expired refresh-token rows are deleted by the worker's hourly sweep.

### Portal API contract

| Call | Request | Success | Failure |
|---|---|---|---|
| Login | `POST /api/admin/auth/login`, JSON `{email,password}` | 200 `{user, csrfToken, accessTokenExpiresAt, refreshTokenExpiresAt}` + both cookies | 401 bad credentials or disabled, 423 locked, 422 invalid body, 403 missing or foreign Origin |
| Refresh | `POST /api/admin/auth/refresh`, no body | 200, same body as login, new cookies | 401 (cookies cleared): missing, expired, revoked or reused. 403 missing or foreign Origin. 5xx: cookies kept, retry later |
| Logout | `POST /api/admin/auth/logout` + `X-CSRF-Token` | 204, cookies cleared | 403 missing or wrong CSRF token, or missing or foreign Origin |
| Profile | `GET /api/admin/me` | 200 `{user, csrfToken}` | 401 |
| Anything else | cookie + `X-CSRF-Token` on POST/PATCH/PUT | as before | 401 not authenticated, 403 CSRF or role |

What the portal must do:
- Send every request with `credentials: "include"`.
- Keep `csrfToken` in memory only, never in `localStorage`. On page load, call `/me`. If that returns 401, call refresh once, which also returns `csrfToken`.
- On any 401 from a protected route, call refresh **once** and retry the request. Share one in-flight refresh promise across the tab (single-flight), and coordinate tabs with `navigator.locks.request("sb-refresh", …)`. Correctness does **not** depend on this: the backend's concurrency grace handles races. Single-flight just avoids needless requests. If refresh returns 401, go to the login page. If it returns 5xx or a network error, retry once after a short delay: within the grace window, a retry after a lost response gets the same session back.
- Optionally refresh shortly before `accessTokenExpiresAt`.

## Tests

| Command | Needs |
|---|---|
| `npm run test:unit` | nothing (unit + security) |
| `npm run test:db` | `.env.test` with `TEST_DATABASE_URL=postgresql://…/sync_billing_test` |
| BullMQ/Redis test | `TEST_REDIS_URL` (set in CI) |
| `npm run bench:numbering -- 2000 16` | same test DB (**truncates it**) |

For a **full** run (nothing skipped), set both `TEST_DATABASE_URL` and `TEST_REDIS_URL` to disposable services, never the development ones. `tests/concurrency/refresh-token.concurrency.test.ts` also spawns child Node processes (via `tsx`) against the same test database.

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
