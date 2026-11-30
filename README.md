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

**Roles.** `ADMIN` is the only administrative role and has full access to every `/api/admin/*` operation (integrations and API keys, series, reservations, invoices and credit notes, register, audit, replays, metrics, admin users). There is no FINANCE role: the database enum, the API (`POST /api/admin/users` rejects any other role with 422) and the router-level `requireRole("ADMIN")` gate all enforce this. Integrations are not admin users; they keep API-key + HMAC authentication.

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
| Claims | `sub iss aud iat exp jti role=ADMIN fam token_use=access` | `sub iss aud iat exp jti fam token_use=refresh` |
| Stored server-side | nothing | a SHA-256 hash in `admin_refresh_token` (never the JWT) |

Both cookies are `HttpOnly; SameSite=Strict`, are `Secure` when `NODE_ENV=production`, and are host-only unless `ADMIN_AUTH_COOKIE_DOMAIN` is set. Tokens are never sent in JSON, URLs or the `Authorization` header.

**Every request** to a protected route verifies the access JWT: fixed algorithm, signature, `iss`, `aud`, `exp`, the required claims and `role=ADMIN`. It then checks in PostgreSQL that the admin is still `ACTIVE` and that the token family (`fam`) is not revoked. So logout, password reset, disabling an account and reuse detection all take effect immediately, without waiting 15 minutes.

**Refresh** (`POST /api/admin/auth/refresh`) works like this:
- It atomically claims the presented refresh token with a single conditional `UPDATE`, then issues a new refresh and access token in the same family.
- Presenting a token that was already rotated is treated as theft. The whole family is revoked and `ADMIN_REFRESH_TOKEN_REUSE_DETECTED` is audited.
- If several refreshes with the same token arrive at once, exactly one rotates it. The rest count as reuse, so the family is revoked. The portal must therefore run **one refresh at a time** (see the contract below).

**CSRF:** `csrfToken = HMAC(key derived from JWT_ACCESS_SECRET, family id)`. It is returned by login, refresh and `/me`, and must be echoed in `X-CSRF-Token` on every state-changing request. A foreign `Origin` is rejected on every POST, PATCH and PUT, including login, refresh and logout.

**Logout** (`POST /api/admin/auth/logout`) revokes the current family and clears both cookies. It needs the CSRF token whenever there is a session to revoke, and it still works after the access token has expired. Expired refresh-token rows are deleted by the worker's hourly sweep.

### Portal API contract

| Call | Request | Success | Failure |
|---|---|---|---|
| Login | `POST /api/admin/auth/login`, JSON `{email,password}` | 200 `{user, csrfToken, accessTokenExpiresAt, refreshTokenExpiresAt}` + both cookies | 401 bad credentials or disabled, 423 locked, 422 invalid body, 403 foreign Origin |
| Refresh | `POST /api/admin/auth/refresh`, no body | 200, same body as login, new cookies | 401 (cookies cleared): missing, expired, revoked or reused |
| Logout | `POST /api/admin/auth/logout` + `X-CSRF-Token` | 204, cookies cleared | 403 missing or wrong CSRF token |
| Profile | `GET /api/admin/me` | 200 `{user, csrfToken}` | 401 |
| Anything else | cookie + `X-CSRF-Token` on POST/PATCH/PUT | as before | 401 not authenticated, 403 CSRF or role |

What the portal must do:
- Send every request with `credentials: "include"`.
- Keep `csrfToken` in memory only, never in `localStorage`. On page load, call `/me`. If that returns 401, call refresh once, which also returns `csrfToken`.
- On any 401 from a protected route, call refresh **once** and retry the request. Share one in-flight refresh promise across the tab (single-flight), and coordinate tabs with `navigator.locks.request("sb-refresh", …)`, so two refreshes never race. If refresh returns 401, go to the login page.
- Optionally refresh shortly before `accessTokenExpiresAt`.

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
