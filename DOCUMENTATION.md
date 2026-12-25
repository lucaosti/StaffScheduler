# Staff Scheduler — Technical Documentation

This document is the reference for architecture, domain model, database schema, API, security/RBAC, scheduling engine, module system, operations and architectural decisions. The quick start and command reference are in [`README.md`](./README.md); the contribution process, the gate every change must pass and the testing strategy are in [`.github/CONTRIBUTING.md`](./.github/CONTRIBUTING.md).

---

## Table of contents

- [1. Architecture overview](#1-architecture-overview)
- [2. Domain model](#2-domain-model)
- [3. Database schema](#3-database-schema)
- [4. API reference](#4-api-reference)
- [5. Security and RBAC](#5-security-and-rbac)
- [6. Scheduling engine](#6-scheduling-engine)
- [7. Module system](#7-module-system)
  - [7a. Attendance tracking](#7a-attendance-tracking)
  - [7b. Business policies](#7b-business-policies)
  - [7c. Notifications](#7c-notifications)
  - [7d. Outbound webhooks](#7d-outbound-webhooks)
  - [7f. Frontend internationalization (i18n) and RTL](#7f-frontend-internationalization-i18n-and-rtl)
  - [7g. Mobile app (Capacitor)](#7g-mobile-app-capacitor)
  - [7h. Calendar feeds](#7h-calendar-feeds)
- [8. Delegation framework](#8-delegation-framework)
- [9. Approval workflows](#9-approval-workflows)
  - [9a. Responsibility matrix](#9a-responsibility-matrix)
  - [9b. Structure-vs-person decision delegation](#9b-structure-vs-person-decision-delegation)
  - [9c. Shift swaps](#9c-shift-swaps)
- [10. Audit trail](#10-audit-trail)
  - [10a. Observability and operations](#10a-observability-and-operations)
- [11. Extension points](#11-extension-points)
- [12. Development guidelines](#12-development-guidelines)
- [13. Architectural decisions](#13-architectural-decisions)
- [14. Contribution and review process](#14-contribution-and-review-process)
- [15. Security policy](#15-security-policy)
- [16. Testing and verification](#16-testing-and-verification)

---

## 1. Architecture overview

Three-tier separation of concerns:

```text
┌─────────────────────┐    HTTPS    ┌─────────────────────┐    SQL    ┌──────────────────┐
│  Frontend (React)   │ ──────────► │  Backend (Express)  │ ───────► │  MySQL 8         │
│  TypeScript SPA     │ ◄────────── │  TypeScript REST    │ ◄─────── │  pooled access   │
└─────────────────────┘    JSON     └─────────────────────┘          └──────────────────┘
```

The frontend is a React SPA. The backend is an Express REST API. Durable state lives in MySQL; JWTs are stored client-side and validated on every request. Ephemeral shared state — the token-revocation blacklist, the auth-context cache and the module cache — uses **Redis when reachable** (on by default, `backend/src/config/redis.ts`), so several backend instances stay consistent and revocation survives a restart; without Redis those caches fall back transparently to process-local state, keeping single-instance and local runs zero-configuration. That cross-instance guarantee holds only while Redis is reachable: a logout recorded during a Redis outage lives in the serving instance's memory (which keeps honouring it after Redis recovers), so other replicas, or a restarted one, accept that access token until it expires — at most `JWT_EXPIRES_IN`, 15 minutes by default. Refresh tokens and deactivation are enforced from MySQL and are unaffected. The API layer itself remains stateless, so it scales horizontally behind a load balancer once Redis holds the shared caches.

### Backend structure

```text
backend/src/
├── config/           # env vars, database pool factory, Redis client, Winston logger
├── errors/           # AppError hierarchy (NotFound/Conflict/Forbidden/Validation/Unauthorized)
├── middleware/       # authenticate, requirePermission, requireModule, validation,
│                     #   errorHandler, requestContext
├── observability/    # Prometheus metrics + OpenTelemetry tracing bootstrap
├── schemas/          # re-exports the canonical Zod schemas from @staff-scheduler/shared
├── routes/           # one router factory per resource; each is createXRouter(pool)
├── services/         # one class per domain; receives pool in constructor
├── optimization/     # Python OR-Tools bridge + the canonical constraint validator
└── types/index.ts    # canonical TypeScript interfaces (single source of truth)
```

**Route → Service pattern**: routes validate input (via Zod middleware), call one service method, return JSON. Services own all SQL and business rules; they throw named errors on failure. No global singletons (the `database` singleton in `config/database.ts` is an exception used directly by the user and kiosk authentication middleware and the health checks; `src/index.ts` hands its pool to every router).

### Split service architecture

Two god-classes were broken up along their natural seams:

- `AssignmentService` is the entry point the routes use. It books people on shifts (through `placement.ts`), updates, deletes and lists assignments, and writes the audit entries and webhook events. `AssignmentOrchestrator` holds the status changes (confirm, decline, cancel, complete) and the read-only totals. `AssignmentValidator` holds the read-only checks whether a person can take a shift, which shift swaps and on-call periods use too.
- `ScheduleService` → `ScheduleOptimizationOrchestrator` (optimization request lifecycle, Python bridge, fallback). `ScheduleService` retains CRUD; the orchestrator handles the heavy optimization path.

### Request correlation IDs

`src/middleware/requestContext.ts` uses Node's `AsyncLocalStorage` to propagate a per-request UUID through the entire call stack without threading it through function arguments.

- Every incoming request receives a `randomUUID()` request ID.
- The ID is written to the `X-Request-Id` response header.
- `getRequestId()` can be called anywhere in the call stack (services, utilities) to retrieve the current request's ID for structured logging.

The middleware is applied early in `src/app.ts`, before any route handlers — and,
when tracing is enabled, the same id is stamped onto the active OpenTelemetry span
as `request.id`, so logs, the response header and traces all correlate.

### Frontend structure

```text
frontend/src/
├── contexts/AuthContext.tsx    # JWT state (login / logout / token refresh)
├── api/                        # generated OpenAPI types + typed fetch client
├── lib/queryClient.ts          # shared TanStack Query client (one cache)
├── hooks/                      # server-state hooks: queries + mutations per domain
├── services/
│   ├── apiUtils.ts             # ApiError, handleResponse<T>, getAuthHeaders
│   └── (per-domain clients)
├── pages/                      # route-level components
├── components/                 # reusable UI (incl. QueryState / ErrorAlert)
└── test-utils/                 # render helper providing an isolated QueryClient
```

**Server state lives in TanStack Query hooks, not in components.** Pages read data
through a hook in `hooks/` and mutate through that hook's mutations, which invalidate
the relevant query key — so a component never hand-rolls loading/error flags or manual
refetch-after-mutation. Service modules still expose the HTTP calls; they use the
generated typed client (`api/client`) where the endpoint is in the OpenAPI spec, and
otherwise `handleResponse` + `getAuthHeaders` from `./apiUtils`. The frontend proxies
all `/api/*` requests to `http://localhost:3001` in development.

**Bootstrap is CSS only.** Bootstrap's JavaScript is not loaded, so `data-bs-toggle`,
`data-bs-dismiss` and the other plugin attributes do nothing. Menus use
`components/Dropdown.tsx`; collapses, dismissible alerts and modals are React state.
Every dialog uses `components/Modal.tsx`, a modal `<dialog>`: it takes its name from its
title, keeps the keyboard focus inside and gives it back when it closes.
Loading `bootstrap.bundle` was rejected because its plugins mutate DOM that React
renders, and a re-render silently undoes them (#840).

---

## 2. Domain model

### Core entities

| Entity | Description |
|---|---|
| `users` | Any person with a system account; schedulable staff + managers + admins |
| `departments` | Scheduling unit; owns schedules and shifts; optionally linked to an org unit |
| `org_units` | Hierarchical organizational tree (self-referencing via `parent_id`) |
| `schedules` | Period-based plan for a department (draft → published → archived) |
| `shifts` | Single time-slot within a schedule; has min/max staffing |
| `shift_assignments` | User assigned to a shift (pending / confirmed / completed / cancelled) |
| `roles` | Configurable bundles of permissions (data, not code). At most one has `is_default`: the role of an account created without one |
| `permissions` | Fixed capability codes that application code checks |
| `user_roles` | Scoped, time-bound role grants to users |
| `delegations` | Temporary permission grants from one user to another |
| `approval_workflows` | Ordered multi-step approval chains per change type. A row without a change type keeps steps no longer in use |
| `approval_steps` | Individual step in a workflow with approver scope and escalation timeout |
| `responsibility_rules` | Multi-dimensional matrix: (subject group × permission code) → responsible org unit |
| `modules` | Switches of the optional modules; a disabled module's routes answer 404 (§7) |
| `audit_logs` | Immutable record of every sensitive mutation |
| `policies` | Configurable business rules (with exception requests) |
| `leave_entitlements` | Vacation days a year of a person, each row in force from its year until the next one |
| `public_holidays` | Holidays of an org unit and of every unit below it |

---

## 3. Database schema

Source of truth: [`backend/db/migrations/`](./backend/db/migrations) — dbmate SQL migrations, applied in filename order and tracked in the `schema_migrations` table.

Apply pending migrations (schema only, no data): `cd backend && npm run db:migrate` (alias: `db:init`)

Create a new migration: `npm run db:migrate:new -- <snake_case_name>`; check state with `npm run db:migrate:status`; undo the latest with `npm run db:migrate:rollback`. Every migration must define both `-- migrate:up` and `-- migrate:down` sections (CI verifies the down path with a rollback + reapply pass). Under Docker Compose, a one-shot `migrate` service applies pending migrations before the backend starts.

#### Adopting migrations on a pre-existing database

Databases created before the migration system existed already contain the full baseline schema, so the baseline migration must be recorded as applied — **not** executed — exactly once, before the first `dbmate up`:

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(128) PRIMARY KEY);
INSERT IGNORE INTO schema_migrations (version) VALUES ('20260719000000');
```

After this one-time step, `npm run db:migrate` (or the compose `migrate` service) applies only newer migrations. Fresh databases need nothing special: the baseline simply runs as the first migration.

#### Upgrading to one organization per installation

Older versions stored an organization name typed by hand on accounts, module overrides, field rules, translation overrides, webhooks and SSO providers. One installation serves one organization, so migration `20261224000000` drops that name everywhere. Stop the backend for this deploy: the running version reads the dropped columns, and so it does the status columns of on-call periods that `20261224003000` drops in the same release. That migration also deletes the on-call periods marked `cancelled`. Only a direct API call could mark them; the application deletes a period instead.

With no name or one name in use, the migration needs nothing from you. A module override, field rule or translation set stored under the name replaces the general one, and from then on applies to every account, as every webhook and SSO provider does.

With several names it stops before changing anything, with an error that names the constraint `several_organization_names_are_in_use`. List them:

```sql
SELECT 'users' AS stored_in, organization_name, COUNT(*) AS entries FROM users GROUP BY organization_name
UNION ALL SELECT 'organization_module_overrides', organization_name, COUNT(*) FROM organization_module_overrides GROUP BY organization_name
UNION ALL SELECT 'employee_field_policies', organization_name, COUNT(*) FROM employee_field_policies GROUP BY organization_name
UNION ALL SELECT 'translation_overrides', organization_name, COUNT(*) FROM translation_overrides GROUP BY organization_name
UNION ALL SELECT 'webhook_subscriptions', organization_name, COUNT(*) FROM webhook_subscriptions GROUP BY organization_name
UNION ALL SELECT 'sso_providers', organization_name, COUNT(*) FROM sso_providers GROUP BY organization_name;
```

Take a backup and choose the name to keep. Set it on every account (`UPDATE users SET organization_name = 'Kept name'`). In the other tables, delete the rows of the other names that you do not want, and set the kept name on the rest. Two names that hold a value for the same module, field or locale collide there, so keep one of the two. Then run the migration again. If the names are separate organizations that must not see each other's data, install the application once for each.

#### Upgrading to encrypted client secrets

Older versions stored the client secret of each SSO provider in plain text. Migration `20261224150000` deletes these secrets, and nobody can sign in through a provider until an administrator sets `SSO_SECRET_KEY` and enters its secret again in Settings → Single Sign-On. Older backups still contain the deleted secrets, so create new ones at the identity provider.

#### Upgrading from the payroll export

The payroll export to Gusto is gone. Migration `20261224170000` drops its table, `payroll_export_jobs`, and deletes the history of past exports with it. Stop the backend for this deploy, as for the migration to one organization: the older version still writes to the table. If you want to keep the history, take a backup or save the table first.

Demo data (idempotent): `npm run db:seed:demo`

### Key schema decisions

- **No ORM** — raw `mysql2/promise` with parameterized queries.
- **`users.role` removed** — the legacy `ENUM('admin','manager','employee')` was replaced in PR #102 by the configurable RBAC tables (`permissions`, `roles`, `role_permissions`, `user_roles`).
- **`departments.org_unit_id`** — optional FK added in PR #103 to enable org-tree scoping of schedules and shifts, and later reused as the bridge that lets `employee_loans` (scoped to `org_units`) extend a department's scheduling candidate pool.
- **`audit_logs.before_snapshot` / `after_snapshot`** — JSON columns for field-level change capture.
- **Deferred FKs** — FKs that reference tables defined later in the baseline are added via `ALTER TABLE` at the end of the initial migration.

---

## 4. API reference

### Response envelope

Every endpoint returns:

```json
{ "success": true,  "data": <T>, "message": "..." }
{ "success": false, "error": { "code": "ERROR_CODE", "message": "Human-readable" } }
```

The `code` field is always present in error responses. `message` is safe for display in production.

An internal fault (anything that is not a typed `AppError` or a database constraint violation, which `toAppError` turns into one) is always rendered as `500 { "code": "INTERNAL_ERROR", "message": "An internal error occurred", "requestId": "<uuid>" }`, in every `NODE_ENV` (#895): the driver/library message and any driver `code` (`ER_…`) are logged, never sent. `requestId` is the same value as the `X-Request-Id` header and the `requestId` on the server's log entry, so a user can quote it and support can find the cause; CORS exposes `X-Request-Id` so a cross-origin client can read it too. No route renders a caught fault's message itself — routes re-render only typed errors. A malformed JSON body or an oversized payload (body-parser's exposed 4xx errors) answers with its own status and `code: "BAD_REQUEST"`. The frontend never shows a 5xx's text: `handleResponse` and `ErrorAlert` render a translated "something went wrong on our side" sentence with the request id instead.

### Authoritative contract

The single source of truth is [`backend/openapi/openapi.json`](./backend/openapi/openapi.json), served live at `http://localhost:3001/api/docs` (Swagger UI). When this file conflicts with the spec, the spec wins.

### Base URL

`http://localhost:3001/api/v1` (development). Every endpoint in this document is written relative to this base — `POST /auth/login` means `POST /api/v1/auth/login`.

**Legacy `/api` prefix (#319)**: retired as a live mount. A request to the bare `/api/...` prefix now gets a 308 redirect to the equivalent `/api/v1/...` path — method and body are preserved, but a client still depending on the old prefix should move to `/api/v1` directly rather than relying on the redirect indefinitely.

### Authentication

```text
POST /auth/login                    { email, password, code?, methodType? } → sets httpOnly cookie "token"; body: { user: { id, email, firstName, lastName, roles, permissions } }
POST /auth/login/challenge          { email, password, methodType } → pre-session challenge request (email code delivery, WebAuthn assertion options)
GET  /auth/verify                   (cookie) → { user }
POST /auth/refresh                  (cookie) → rotates cookie; body: { user }; 409 REFRESH_SUPERSEDED when a concurrent refresh just rotated it
POST /auth/refresh/logout           (cookie) → revokes the refresh-token family, blacklists the JTI if still valid, clears both cookies
POST /auth/password-reset/request   { email } → always the same 200; emails a one-time link to an active account
POST /auth/password-reset/confirm   { token, password } → sets the password of a reset or an invitation
GET  /users/:id/export              (privacy.manage) → the data of a person as a JSON file (§10)
POST /users/:id/erase               { name } (privacy.manage) → erases it for good (§10)
POST /auth/password                 (cookie) { currentPassword, newPassword } → changes one's own password, ends every other session and sets new cookies
POST /users/:id/password-link       (user.manage) → { passwordLink }; an invitation until the person has signed in, a reset afterwards
```

With `X-Client-Type: mobile` (see "Mobile client: token-based variant" below),
`/login` and `/refresh` additionally set `accessToken`/`refreshToken` on the
response body, alongside the cookies above rather than instead of them; and
`/refresh` and `/refresh/logout` also accept `{ refreshToken }` in the body as a
fallback when the cookie is absent. Neither behavior is present without that header.

JWT payload: `{ userId, jti }` — no role. Permissions are resolved from the DB on every request. The `jti` field enables server-side revocation on logout via a blacklist with TTL-based expiry, held in the shared cache store (Redis when reachable, in-process otherwise). The cookie lifetime tracks `JWT_EXPIRES_IN` so cookie and token always expire together.

**Two-factor authentication**: when an account has ANY method enabled (`POST /auth/2fa/setup` + `/enable`, with an optional `methodType` — see the method registry below), login additionally requires `code` (and, when the enrolled method isn't TOTP, `methodType`) — that method's code/assertion, or an unused recovery code. A password-valid login without `code` answers 401 `TWO_FACTOR_REQUIRED`, whose response carries `data.methods` (the account's enabled method types, so the client knows what to offer); a wrong code answers 401 `TWO_FACTOR_INVALID`. Disabling one method (`POST /auth/2fa/disable`) likewise requires a valid code for that method, or a recovery code. So does adding a method to an account that already has one: `/setup` takes `currentCode` (and `currentMethodType`) and answers 403 without a valid code from an enabled method, so a stolen session cannot enrol a factor of its own. `POST /auth/2fa/setup` on a method that is already enabled answers 409 and changes nothing (#817) — setup used to reset the method to disabled, which let a session turn 2FA off without the code `/disable` demands; to re-enrol, disable with a code first. A setup that loses a race with a concurrent enable also answers 409 rather than returning setup data that could never be confirmed. `POST /auth/2fa/enable` refusals keep their own status under `TWO_FACTOR_ENABLE_FAILED` (400 wrong code, 409 no pending setup or already enabled, 404 no such user); an unexpected fault is a generic 500. Accepted codes are single-use: TOTP's matched time-step counter and email/WebAuthn's challenge are cleared via a compare-and-set update on verification, so an intercepted code/challenge cannot be replayed; recovery-code consumption uses the same compare-and-set pattern.

**Method registry**: `TwoFactorService` is a dispatcher over `TwoFactorMethodProvider` implementations keyed by `TwoFactorMethodType` (`'totp' | 'webauthn' | 'email'`) — TOTP (`TotpProvider`), email one-time codes (`EmailCodeProvider`), and WebAuthn/passkeys (`WebAuthnProvider`) are all registered, each slotting into the same provider map with no change to the dispatcher, the routes, or the request schema. Enrollment data is per-user-per-method in `two_factor_methods` (`secret_data` is a provider-specific JSON blob — a TOTP secret and a WebAuthn credential have nothing in common, so dedicated `users` columns per method would force a migration per provider and leave most columns NULL for most rows; the table's `UNIQUE(user_id, method_type)` also means one passkey per user, not a full passkey manager — sufficient for a second factor). Recovery codes stay OFF that table, on `users.two_factor_recovery_codes`: they authenticate "you own this account," not "you have this specific method," so there is one set per user regardless of how many methods are enrolled — generated the first time ANY method is enabled, reused (not regenerated) when a second method is added, and cleared only once the last enabled method is removed. Every public `TwoFactorService` method defaults its `methodType` parameter to `'totp'`, so a caller that only ever used TOTP (every caller before #591) is unaffected.

**Multi-method routes and login (#591, part of #331)**: `GET /auth/2fa/methods` lists the caller's own enabled method types (`methods`) and those that can be set up (`available`: `email` only when the server can send email). Settings offers the available ones, and still shows an enabled one that is not, so that it can be turned off, with a recovery code if need be; `POST /auth/2fa/setup`/`/enable`/`/disable`/`/verify` all accept an optional `methodType` (defaults to `'totp'`); `POST /auth/2fa/challenge` (authenticated) requests a fresh challenge for an already-enabled method via `TwoFactorService.requestChallenge`. Login itself now checks `hasAnyEnabled`/`listEnabledMethods` rather than hardcoding the `'totp'` provider. For a method that needs a challenge before it can be verified (email, WebAuthn) but the caller has no session yet, `POST /auth/login/challenge` is the pre-session equivalent of `/auth/2fa/challenge`: it re-verifies email+password (the same reason `/login` itself waits for a valid password before revealing anything 2FA-related — an unauthenticated caller must not be able to trigger an email send, or learn a WebAuthn credential exists, for an arbitrary address by guessing it) before issuing the challenge. It is intentionally NOT under `/auth/2fa/*`, which is entirely behind `authenticate` — living alongside `/auth/login` instead means an unauthenticated request never has to pass through that router's gate at all.

**Frontend (#594, part of #331)**: `TwoFactorSection.tsx` (Settings) renders one row per available method (TOTP, WebAuthn, email), each with its own enrollment and disable flow rather than one shared form, since disabling now targets ONE method. `Login.tsx` renders the method picker from `TWO_FACTOR_REQUIRED`'s `data.methods` (via `ApiError.data`, added for exactly this) and, for a method that needs a challenge (email, WebAuthn), calls `POST /auth/login/challenge` before a code can be produced. Every method's step also offers "Use a recovery code instead", for a lost device or a server that sends no email; it opens the code field with the full keyboard, since these codes contain letters. WebAuthn ceremonies go through `services/webAuthnClient.ts`, a thin wrapper over `@simplewebauthn/browser`'s `startRegistration`/`startAuthentication` that translates ceremony failures (the user cancels the OS passkey prompt, the browser lacks WebAuthn support) into a message a person can act on rather than a generic "request failed". WebAuthn's browser gesture requirement shapes two UI decisions: enrollment shows an explicit "Continue with passkey" button rather than auto-running the ceremony right after `beginTwoFactorSetup`'s `await` (chaining across that boundary risks the browser silently refusing the prompt), and disabling a passkey-only account offers "Use a recovery code instead" as a fallback, since there is no code field to type into otherwise.

**Delivered challenge codes**: unlike TOTP, an email or WebAuthn code/assertion cannot be computed from a stored secret — it must be generated first, and for email, sent. `TwoFactorMethodProvider.requestChallenge` is that extra, OPTIONAL step (TOTP has no equivalent and simply omits it; `TwoFactorService.requestChallenge(userId, methodType)` throws a clear error for a method whose provider doesn't implement it, same as for an unregistered method type). Its return value is provider-specific: `EmailCodeProvider` writes directly to `email_outbox` with `notification_id = NULL` — not through `NotificationService.notify()`, because a one-time code has no business sitting in someone's in-app notification list — delivered by the same `OutboxWorker`, with the same retry behaviour, as every other outbound email, and returns nothing (the code goes out of band). `WebAuthnProvider` has no delivery channel at all: the challenge itself (a `PublicKeyCredentialRequestOptionsJSON`) IS what the browser needs to call `navigator.credentials.get()`, so `requestChallenge` returns it directly rather than sending it anywhere. Codes/challenges are single-use via the same compare-and-set pattern as TOTP's replay guard; email codes are additionally 6-digit and SHA-256-hashed at rest (a fast hash, not bcrypt — a low-entropy short-lived code gains nothing from a slow per-hash cost that expiry+single-use don't already provide). `EmailCodeProvider` refuses to operate at all when `isEmailConfigured()` is false, rather than silently enrolling an undeliverable method.

**WebAuthn/passkeys (#587, part of #331)**: `WebAuthnProvider` wraps `@simplewebauthn/server`. The relying party ID is derived from the bare hostname of `CORS_ORIGIN`'s first entry, the web app (`new URL(config.cors.origin).hostname`) — WebAuthn ties every credential to a specific RP ID, so this must match the frontend's real origin in every environment, not a hardcoded value. `beginSetup` calls `generateRegistrationOptions` and returns the whole options object as the setup payload (the browser passes it straight to its passkey-creation call); `confirmEnable`'s `code` parameter is a JSON-stringified `RegistrationResponseJSON` rather than a short code — the interface's `code: string` is reused as-is (not widened) so no other layer needs to know WebAuthn's payload is richer. The credential's public key (`Uint8Array`) is base64-encoded for JSON storage in `secret_data` and decoded back whenever a credential needs reconstructing for `verifyAuthenticationResponse`. The counter `@simplewebauthn` returns after a successful authentication is persisted (clone-detection bookkeeping the library's own docs recommend keeping) but not independently re-validated — the library's `verified` boolean is treated as authoritative, and the challenge-based compare-and-set is what actually prevents replay.

### List endpoints: filtering and pagination

List endpoints accept `?page` and `?pageSize` (max 200, default 25). When
either is present the response carries a `meta` block
(`{ total, page, pageSize, pages }`) alongside `data`; when neither is present
the plain `{ success, data }` shape is returned, for backward compatibility.

Every paginated SELECT renders its window with `limitOffsetClause` in
`backend/src/utils/sql.ts`, never `LIMIT ? OFFSET ?`: under `pool.execute()`
MySQL's binary protocol rejects a bound LIMIT/OFFSET with ER_WRONG_ARGUMENTS,
which made the employees, users, assignments, schedules and shifts listings
answer 500 to any `?page` request (#824). The helper inlines integers it
derives and clamps itself, so no caller text reaches the SQL. Each paginated
listing — those five plus the audit log, whose entries
routinely share a `created_at` second — orders by its `id` last, so a page
boundary never repeats or skips a row; the notification and webhook-delivery
feeds do the same so the rows a limit keeps are stable.

Query filters are validated with `validateQuery(schema)` against a Zod schema
in `@staff-scheduler/shared`, the same way bodies and path params are, and the
spec's `parameters` are **generated** from those schemas by
`npm run openapi:generate`.

This is deliberate. Request bodies were generated and drift-checked from the
start, but `parameters` were hand-curated prose that nothing compared against
the code — so they drifted: six endpoints published filters their handlers
never read (`GET /assignments` ignored all seven of its documented filters;
`/departments`, `/schedules`, `/employees`, `/users` and `/shifts` each ignored
one or more), and the reporting endpoints published `startDate`/`endDate` while
the code read `start`/`end`. A caller narrowing by `userId` or `isActive`
silently received everything.

The check runs in **both directions**, because each catches a defect the other
cannot:

- the spec documents a query parameter with no `validateQuery` behind it — the
  API promises a filter nothing parses;
- a handler reads `req.query` with no `validateQuery` on its route — the API
  accepts a filter the spec never mentions, so the generated client cannot
  offer it and the value reaches the service unvalidated.

Both fail generation, and `openapi.contract.test.ts` asserts the same two
properties in the normal Jest run. Together they make the query contract
complete: nothing documented is unparsed, and nothing parsed is undocumented.
Reading `req.query` or `req.body` directly in a route is therefore a failing
build, not a stale-documentation problem.
Generation also fails on a route that takes a path parameter without `validateParams`.

Both directions resolve `$ref` parameters before classifying them, because a
`$ref` entry carries only `$ref` and no `in`: testing `parameter.in === 'query'`
reads `undefined` and treats a referenced query parameter as though it were not
one. Since query parameters are generated, a referenced one is by construction
hand-written — precisely the case that needed checking, and the only one the
guards skipped. That blind spot let two reusable parameters,
`components.parameters.pageQuery` and `limitQuery`, publish a `limit` filter on
six operations no schema accepts (queries are schema-validated, so a client
following the contract had it stripped silently) and a duplicate `page` on four
of them, through a generator reporting a clean run. Both components are gone.
One of the six was `limit` on `GET /dashboard/activities`, whose handler
took `_req` and hardcoded `LIMIT 10`; it was made a real validated parameter
bounded at 50, and the endpoint itself was later removed altogether (#719) once
it turned out nothing called it and that it duplicated `/audit-logs`, which
is what the frontend actually reads that feed from. A reusable parameter no
operation references now fails generation, and `in: 'path'` refs (the
structural `id`) stay hand-written.

A request body is marked `required` only when its schema has at least one
required field, so an all-optional body (the free-text audit `reason` /
`justification` fields) does not force every caller to send `{}`.

**Every** domain component in `components.schemas` is generated from the Zod
schemas in `packages/shared/src/domain.ts`, where each type is a `z.infer` of
its schema rather than a second hand-written copy. Only `ApiSuccess` and `ApiError` remain hand-written: they describe the
response wrapper itself, not a domain entity, so there is no single type to
derive them from — and a contract test asserts the hand-written set is exactly
those two, so nothing can quietly rejoin the surface that drifted.

`PaginationMeta` was on that list until it turned out to be wrong: it published
`limit` and `totalPages` while `sendPaginated` has always emitted `pageSize`
and `pages`, so every paginated response documented two fields that never
arrive and omitted two that do. It survived the phantom-field check because
that check is textual — it asks whether a name exists anywhere in the source,
not whether it belongs to that entity — and `totalPages` existed in a second,
unused pagination helper with a different shape. Deriving the component made
the comparison exact, and the dead helper is gone. They
had previously drifted into describing an older model — `User.role`, a field
the API has never sent; `Permission.category`/`key` instead of
`code`/`resource`/`action`; `Role.isBuiltin` instead of `isSystem` — which is
worse than an omission, because a client generated from them gets wrong types.
Every generation run lists whatever is still hand-written, so the remaining
surface is stated rather than silently tolerated — and a contract test asserts that no
component, generated or hand-written, publishes a field that exists nowhere in
the source. Four did: `Department.memberCount` (the real field is
`employeeCount`), `Policy.valueType`, `TimeOffRequest.reviewedBy` (the reviewer
FK is `reviewerId`), and `Employee.employeeNumber` — the last on a component
for an entity the system does not have, since `GET /employees` returns users.
That component is gone and the endpoint references `User`.

Timestamps are the one place where the published shape and the in-process type
legitimately differ: the schema is `string | Date`, because mysql2 hands the
backend `Date` objects, while the wire form is always a string. The shared
`timestamp` schema is tagged so the generator emits
`{ type: 'string', format: 'date-time' }` for it.

An unpaginated list of a resource never comes back cut. More than 5000 matching
rows are refused with `400` (`assertNotCut` in `backend/src/utils/sql.ts`),
exports included, because a short list that looks complete hides what is missing
from it: narrow the filters, or request a page where the endpoint has pages. The
lists that grow without end take a `startDate` and an `endDate`, and their pages
open on the current period. Whoever decides attendance records or time off sees all
that wait for a decision, however old.

The pages follow the same rule, so they stay usable with thousands of people and
many departments:

- **People.** Every field that picks a person (`PersonSelect`) lists the first 200
  active ones. With more, it shows a search that runs on the server. The search on
  users matches the email, the employee number, or any part of "First Last".
- **Names in tables** come with the row: `managerName` on an org unit, `userName`
  on its members and on loans, `approverName` on an approval step, `people` on a
  re-plan proposal.
- **Departments.** With more than 20, the Schedule and Shifts pages and the
  fairness report ask for one before they read its shifts or schedules, because
  they send one request per schedule. The other sections of the pages work
  without a choice.
- **Schedules.** The Schedule page reads those that touch the days on screen, those
  not over yet, and its list 50 at a time.

### Routers

One row per router. In a guard written `a` / `b`, the first is for reading and the
second for writing or deciding.
The org units a permission reaches are in §5. A router or an operation of a module
answers `404` while the module is off (§7). Each operation,
with its body and answers, is in the OpenAPI spec.

| Prefix | Purpose | Guard |
|---|---|---|
| `/auth` | Sign-in, session, password and password links (see "Authentication" above), and sign-in with an identity provider under `/auth/sso` (module: `sso`) | none; authenticated for `/auth/verify` and `/auth/password` |
| `/auth/2fa` | The caller's own two-factor methods: list, set up, turn off, verify (§5) | authenticated |
| `/users` | Accounts and their roles, password links, export and erasure of the data of a person (§10) | `user.read` / `user.manage`; authenticated for the list, which shows what the caller may see, and for one's own account; `privacy.manage` to export and erase |
| `/employees` | Staff roster (scoped by org unit) and the skills each person holds, with a level from 1 to 5 and, optionally, the first and last day each is valid. The hourly rate, the last sign-in and whether two-factor is on come only with the caller's own record and with those of the people they hold `employee.manage` over, here and in `/users`; a value that is left out is not shown, `null` means there is none | `employee.read` / `employee.manage` |
| `/departments` | Departments and their members, and their geofences and kiosks (module: `kiosk`) | authenticated to read the departments the caller manages, heads or belongs to; `department.manage` or `settings.manage` to write; `settings.manage` to delete |
| `/schedules` | Schedule lifecycle (create → publish → archive). Creating, duplicating and changing the dates of a schedule all refuse a period another draft or published schedule of the department covers (`409`). The dates cannot move away from a shift either (`409`); a copy to a shorter period leaves out the shifts that do not fit and answers how many in `skippedShifts`. Generation, its job and re-plan proposals are in §6. `POST /schedules/:id/shifts/from-template` creates one shift per chosen weekday of a range, from a template of the schedule's department. Drafts only, within the schedule's period, at most 366 at once, all or none. A day that already has a shift of that template is skipped and returned in `skippedDates` | `schedule.read` / `schedule.manage`; `schedule.optimize` to generate, follow the job and list re-plan proposals and soft-rule breaches; `schedule.publish` to publish and decide a re-plan; `shift.manage` for shifts from a template; `/schedules/user/:userId`: authenticated for oneself |
| `/shifts` | Shift CRUD, templates. `requiredSkills` on a shift or a template lists the skills it asks for, each with an optional level for everyone and an optional "at least N people at level L"; an update that leaves it out keeps the stored list, and shifts created from a template copy it. `POST /shifts` takes an optional `templateId`, an active template of the same department, which the shift then names. A shift is created, edited and imported only on a day and in the department of its schedule (400), and never in an archived one (409). `GET /shifts/open` lists the shifts the caller can take, and `POST /shifts/:id/take` takes one. `/shifts/staffing-suggestion` belongs to the module `budgets` | `schedule.read` / `shift.manage`; `/open` and `/:id/take`: authenticated |
| `/assignments` | Shift assignment CRUD. `GET /assignments/user/{userId}` takes an optional `startDate` and `endDate` | `assignment.manage`; authenticated for reading, confirming and declining one's own, and for its swap candidates |
| `/shift-swap` | Shift swap requests and the open shift board (§9c) | authenticated / `shiftswap.approve` |
| `/time-off` | Time-off requests, and absences recorded for someone else. `GET /time-off/leave` counts what a period uses of a year's leave (§9). `/unavailability` holds the days people declare they cannot work: the caller's own and, with `timeoff.approve`, those of the people in their scope | authenticated / `timeoff.approve` |
| `/attendance` | Clock-in and clock-out, corrections, timesheets and closed periods (§7a). The cost estimate belongs to the module `budgets`, the kiosk punch to `kiosk` | authenticated for one's own; `attendance.read` / `attendance.approve`; the kiosk punch needs a kiosk token |
| `/on-call` | On-call periods and the people on them (module: `on_call`). A period is `assigned` while at least `minStaff` people are on it, otherwise `open`. Putting someone on call while they are absent, or during their own shift, answers 409, and so does moving a period there | `schedule.read` / `oncall.manage`; authenticated for `/on-call/me` |
| `/preferences` | Scheduling preferences, and the working-time limits that apply to a person | authenticated for `/preferences/me`; `preferences.manage` for others |
| `/employment-contracts` | Contract types, the contract of each person over time, and yearly leave entitlements | `employee.read` / `preferences.manage` |
| `/employee-pairings` | Rules on who must or must not work together | `employee.manage` |
| `/skills` | The catalog of skills | `employee.read` / `employee.manage` |
| `/timeline` | Shifts and on-call periods as lanes and bars over a range of dates | `timeline.read`; `timeline.read_all` adds the units the caller does not belong to |
| `/cost-plans` | Cost plan CRUD (admin-set labor-cost targets; module: `budgets`) | `report.read` / `report.manage` |
| `/reports` | Hours, cost, fairness, attendance anomalies and compliance violations, with exports | `report.read` |
| `/skill-gap` | Skill gap analysis (`?departmentId=&start=&end=`, dates YYYY-MM-DD) | `report.read` |
| `/dashboard` | Counters and the attention list | authenticated; `report.read` widens them to its scope and adds the cost |
| `/org` | Org units, memberships, public holidays (`/org/units/:id/holidays`), manager chains, loans (module: `loans`), and who holds or held authority (`/org/authority`, `/org/history`; module: `governance`) | `org_unit.read` / `org_unit.manage`; `employee.manage` for members; authenticated for one's own chain, authority, history and loans; `loan.request` / `loan.approve` |
| `/directory` | User directory + vCard export/import | `user.read` / `user.manage`; authenticated for one's own profile and vCard |
| `/roles` | Roles, their permissions and who holds them. The timelines belong to the module `governance` | `role.manage` |
| `/permissions` | The permission catalog, read only | `role.manage` |
| `/delegations` | Delegation of one's own authority for a period (§8) | authenticated; creating needs `delegation.manage` or `delegation.self` |
| `/approval-workflows` | Configuration of the approval steps (§9) | `approval.manage` |
| `/pending-approvals` | Decisions waiting for the caller, and their chain of command (§9b) | authenticated; only the person who must decide can |
| `/responsibility-rules` | Who is responsible for what (module: `governance`) | `responsibility.read` / `responsibility.manage`; authenticated for `/my-responsibilities` |
| `/policies` | Business policies, compliance presets, and exceptions (module: `policy_exceptions`) | `policy.read` / `policy.manage`; `assignment.manage` for `/policies/validate/assignment`; exceptions: authenticated to ask, `policy.approve` to decide |
| `/employee-field-policies` | Which employee fields are required, what they accept and who can edit them | authenticated / `settings.manage` |
| `/modules` | Modules, on or off | `settings.manage`; authenticated for `/modules/enabled` |
| `/settings` | System settings | `settings.manage`; authenticated to read `/settings/currency` |
| `/sso` | Identity providers (module: `sso`) | `settings.manage` |
| `/i18n` | Texts an administrator replaced (§7f) | authenticated; `settings.manage` for `/i18n/overrides/admin` |
| `/webhooks` | Webhook subscriptions and their deliveries (module: `integrations`) | `settings.manage` |
| `/import` | CSV import of employees and shifts | `employee.manage` for employees, `shift.manage` for shifts |
| `/calendar` | Calendar subscription tokens and iCal feeds (§7h) | authenticated for tokens; the feeds authenticate by token |
| `/notifications` | In-app notifications and push subscriptions; native device tokens belong to the module `integrations` | authenticated |
| `/events` | Server-sent events (`GET /events/stream`) | authenticated |
| `/audit-logs` | The audit trail and its export (§10) | `audit.read` |
| `/system` | Version and runtime information (`GET /system/info`) | none |
| `/health` | Liveness, and readiness at `/health/ready` | none |

Outside the base URL are `GET /metrics` (bearer `METRICS_TOKEN` when it is set, §10a)
and the public documentation at `/api/docs` and `/api/openapi.json`.

**`GET /dashboard/attention-items`** is a shortlist, not a report: shifts in the next two weeks below their minimum staffing, and the caller's own pending approvals sorted oldest-first with counts over 24h/48h/7d. Understaffed shifts, like the counters of `GET /dashboard/stats`, cover the scope of `report.read` for whoever holds it, and the org units the caller belongs to (their own subtree) for anyone else. Pending-approval aging needs no separate scoping: it is built directly on `PendingApprovalService.listForUser`, which already answers "assigned to this person, or their structure" — reusing it rather than re-deriving the same visibility rule a second time. Both lists are capped (20 items) with a `truncated` flag on the shift list when more matched; `/reports` and `/shifts` are where the full picture behind each figure lives. The SPA's Pending Approvals card shows this caller-scoped count; its quick actions are gated on the permissions the server checks for the action (`shift.manage`, `employee.manage`, `schedule.optimize`, `report.read`), and the recent-activity panel is fetched and shown only with `audit.read` (#894).

**Cost plans (decision-support: cost vs. plan).** A cost plan is a fixed labor-cost target an administrator sets for one department over one period (`start_date`/`end_date`, the same period shape `schedules` already uses) — a manager-entered budget figure, not derived from headcount or contracted hours. `POST /cost-plans` creates one; `PUT /cost-plans/{id}` edits its target amount; `GET /cost-plans` / `GET /cost-plans/{id}` list or read one; `DELETE /cost-plans/{id}` removes one. A duplicate department+period is a `409`. Reading requires `report.read`; writing requires `report.manage`, a separate, stronger permission — deciding what the organization is measured against is a different act from viewing the measurement. `GET /dashboard/stats` makes the comparison: `monthlyCostByDepartment` lists each department that has a cost or a plan this month, with its cost and its `target`. A plan counts by the share of its days that falls in the month, so a yearly plan adds about a twelfth of its amount; without a plan the target is null. The list is null without `report.read`, as `monthlyCost` is.

**Batch endpoints (#316)**: `POST /employees/batch` and `POST /assignments/batch` accept up to 200 rows per request and report one outcome per row instead of aborting the whole batch on the first failure — the shape a high-volume integration needs to retry only what actually failed. Both return HTTP 207 with the shared envelope from `packages/shared/src/batch.ts`:

```json
{
  "success": true,
  "data": {
    "results": [
      { "index": 0, "success": true, "data": { "...": "the created row" } },
      { "index": 1, "success": false, "error": { "code": "CONFLICT", "message": "..." } }
    ],
    "succeeded": 1,
    "failed": 1
  }
}
```

`index` is the row's position in the request array — the only way to correlate a failure back to its input, since a row has no id of its own before creation. This is deliberately distinct from `POST /assignments/bulk`, which predates it: that endpoint serves internal callers that want "create what you can, discard the rest" (see `AssignmentService.bulkCreateAssignments`'s header) and returns only the successfully created rows, with no per-row detail. The two are not interchangeable — an integration that needs to know *which* rows failed and why must use `/batch`, not `/bulk`.

### Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `MISSING_TOKEN` | 401 | No `token` cookie and no `Authorization` header |
| `INVALID_TOKEN` | 401 | JWT invalid or expired |
| `TOKEN_REVOKED` | 401 | The session was ended: signed out, or the password changed |
| `USER_NOT_FOUND` | 401 | The account of the session is missing or inactive |
| `UNAUTHORIZED` | 401 | Wrong calendar feed token, or wrong `METRICS_TOKEN` |
| `LOGIN_FAILED` | 401 | Wrong email or password, or an inactive account |
| `TWO_FACTOR_REQUIRED` | 401 | Account has 2FA enabled; login needs `code` (`data.methods` lists which) |
| `TWO_FACTOR_INVALID` | 401 | Wrong 2FA code or recovery code |
| `TWO_FACTOR_ENABLE_FAILED` | 400, 404, 409 | Two-factor sign-in could not be turned on: wrong code, no setup started, or already on |
| `REFRESH_INVALID` | 401 | Refresh token missing, expired, revoked or used twice; sign in again |
| `REFRESH_SUPERSEDED` | 409 | Another request has just rotated the refresh token; try again with the new cookie |
| `MISSING_KIOSK_TOKEN`, `INVALID_KIOSK_TOKEN` | 401 | A kiosk punch without a kiosk token, or with one that is wrong or revoked |
| `SSO_NOT_CONFIGURED` | 409 | A client secret cannot be stored without `SSO_SECRET_KEY`. The codes of a failed SSO sign-in are in §5: they come in the address of the login page, not in an answer |
| `FORBIDDEN` | 403 | Permission not held |
| `NOT_FOUND` | 404 | Resource missing or out of scope, or module disabled |
| `CONFLICT` | 409 | Duplicate resource, or a state that does not allow the change |
| `COMPLIANCE_<rule>` / `POLICY_<key>` | 409 | An assignment refused by a working-time rule (e.g. `COMPLIANCE_MAX_WEEKLY_HOURS`) or a business policy; `error.details` lists every violated rule, the message names the first. These used to reach the client as 500 `INTERNAL_ERROR` (#830) |
| `PLACEMENT_REFUSED` | 409 | The person cannot be put on the shift; `error.details` lists every reason |
| `IN_USE` | 409 | The record is still referenced by others |
| `OPTIMIZATION_NOT_CANCELLABLE` | 409 | The generation has already completed or failed |
| `OPTIMIZATION_CANCELLED` | 409 | The generation was cancelled |
| `OPTIMIZATION_FAILED` | 500 | The generation failed |
| `REFERENCE_NOT_FOUND` | 422 | A record named in the request does not exist |
| `DELEGATION_INVALID` | 422 | The delegation breaks a rule of §8 |
| `VALIDATION_ERROR` | 400 | Invalid request; `error.details` lists the fields |
| `INVALID_INPUT` | 400 | The manager named for a department does not exist, or an administrator tried to deactivate their own account |
| `IMPORT_INVALID` | 400 | A row of an import is wrong; nothing was imported |
| `FIELD_POLICY_VIOLATION` | 400 | An employee field breaks a rule set in Settings |
| `CONSTRAINT_VIOLATION` | 400 | The values contradict each other or the stored record |
| `BAD_REQUEST` | 4xx | The body cannot be read: malformed JSON, or too large |
| `RATE_LIMIT_EXCEEDED` | 429 | Too many requests from one user or address |
| `TOO_MANY_REQUESTS` | 429 | Too many attempts to sign in, or to request or use password links |
| `SERVICE_UNAVAILABLE` | 503 | Transient: a transaction kept losing lock conflicts with concurrent writes, the queue for a database connection is full (`DB_QUEUE_LIMIT`), or a dependency (MySQL) cannot be reached — including inside `authenticate`, which answers this rather than `AUTH_ERROR` during an outage so a client does not mistake it for a broken session. Carries `Retry-After`; retry the request |
| `NOT_READY` | 503 | `GET /health/ready`: a dependency is not available yet |
| `AUTH_ERROR` | 500 | The session could not be checked because of an internal fault |
| `INTERNAL_ERROR` | 500 | Any other internal fault; the log has the cause under the `X-Request-Id` of the answer |

---

## 5. Security and RBAC

### Sessions and tokens

Authentication uses a short-lived access token plus a rotating refresh token,
both in httpOnly `SameSite=Strict` cookies (never exposed to JavaScript):

- **Access token** (`token` cookie): a JWT carrying the user id, a JTI and the user's token version,
  default 15-minute lifetime (`JWT_EXPIRES_IN`). Verified on every request;
  permissions are resolved fresh from the database, so a short access token is
  not a staleness problem. Revoked on logout via the shared JTI blacklist.
- **Refresh token** (`refresh_token` cookie, scoped to the refresh endpoint's own path, `/api/v1/auth/refresh`): an
  opaque 256-bit token whose **hash** is stored in `refresh_tokens`, default
  30-day lifetime (`JWT_REFRESH_EXPIRES_IN`). `POST /auth/refresh` rotates
  it — claiming the presented token with a conditional `UPDATE` and issuing a
  successor in the same family only if that claim won, all in one transaction —
  and mints a new access token. It is deliberately **not** behind the auth
  middleware, so it works exactly when the access token has expired.
- **Reuse detection**: replaying an already-rotated refresh token revokes the
  entire token family (`RefreshTokenService`), bounding a stolen token to one
  rotation window. Spent tokens are kept for this until they expire, then
  `RetentionWorker` deletes them (§10).
- **Concurrent refreshes**: because the claim comes first, two requests racing
  with one token can never both get a successor (that used to fork the family).
  A token presented again within 10 seconds of its rotation is answered
  409 `REFRESH_SUPERSEDED` — nothing issued, nothing revoked, cookies untouched —
  rather than treated as reuse, so two tabs refreshing at once do not sign the
  user out everywhere. The SPA avoids the race in the first place — one
  in-flight refresh per tab, serialised across tabs with a Web Lock where the
  browser has them — and otherwise retries after 250 ms and 1 s, by when the
  winning refresh's cookie has landed in the shared jar. If every retry is
  still superseded, the successor went to another client (a stolen token
  rotated first), so the SPA calls logout, which revokes the family. A replay
  after the window is reuse as above. Rotation locks the owning `users` row
  before the token row — the same order a password change takes — so the two
  cannot deadlock.
- **Expired access token**: the SPA refreshes ahead of expiry on a timer, but a
  timer cannot see `JWT_EXPIRES_IN` (the token is in an httpOnly cookie) nor
  survive sleep or a throttled background tab, so the typed client also answers
  a 401 `INVALID_TOKEN` / `MISSING_TOKEN` / `TOKEN_REVOKED` with one refresh
  (the same single-flight, cross-tab-locked one) and one retry of the request.
  Concurrent 401s share that refresh. The auth endpoints themselves are exempt.
  Only a refused refresh (401, or `REFRESH_SUPERSEDED` after the retries) signs
  the SPA out, and once however many requests were waiting; a 5xx or network
  failure is just the request's error, and at start-up `ProtectedRoute` says why
  and offers to try again. The native app can read its token, so
  there the proactive refresh is scheduled at 80% of the remaining lifetime
  from `exp`, and runs on resume (`visibilitychange`) when the token is within
  two minutes of expiry.
- **Logout** is `POST /auth/refresh/logout`: beneath the refresh cookie's
  path, because that is the only place a browser sends the cookie, and not
  behind the auth middleware, so it works with an expired access token. It
  revokes the presented refresh token's whole family and blacklists the access
  JTI if the access token is still valid; a native client passes its refresh
  token in the body. Widening the cookie path so `/auth/logout` could receive it
  was rejected for the exposure reason above. Before that call the SPA
  deactivates this device's native push token (`DELETE
  /notifications/push/device-token`, registered on every sign-in including a
  restored session) and drops the browser's Web Push subscription, since both
  belong to the device rather than the person and would keep delivering the
  signed-out user's notifications to the next one. That cleanup is bounded to
  1.5 s; the revocation is a `keepalive` request and is sent at once on
  `pagehide`, so closing the tab after Logout still revokes. A sign-in waits
  for a pending revocation, so it can never revoke the new session. The
  TanStack Query cache is cleared whenever the signed-in user changes — before
  the new user's first render on a switch, after the pages unmount on logout.
- **Password changes and deactivation end every session**: `UserService`
  revokes all of the user's refresh tokens, in the same transaction, whenever
  the password is changed (via `/users` or `/employees`) or the account is
  deactivated or deleted, and drops the cached auth context. The same step
  raises `users.token_version`, and `authenticate` answers 401 `TOKEN_REVOKED`
  to an access token that carries an older version, so tokens already issued
  stop at once. Deactivation also revokes the person's calendar feeds and every
  delegation they gave or received, and cancels their open assignments on
  shifts that have not started (`futureShifts.ts`), so those show as short of
  people. It takes the person off the on-call periods that have not started and
  tells the manager of each department which to cover (`on_call.uncovered`, sent
  to whoever deactivated the account where there is no manager). Reactivating
  the account does not bring any of it back.

The SPA refreshes proactively before expiry and falls back to a refresh on page
load, so an active session is never interrupted. See `RefreshTokenService` and
`backend/db/migrations/*_add_refresh_tokens.sql` for the schema rationale.

### Changing a password

Only its owner sets a password, except the initial one an account may be created
with: `PUT /users/:id` and `PUT /employees/:id` refuse a `password` field with
`400`. People change their own in **Settings, Security**. The change takes the
current password, ends every other session and drops an outstanding link. A wrong
current password is `400`, not `401`, which would read as an expired session.
**Settings, Personal** edits one's own name and phone.

### Password reset and invitations

Both are one mechanism, `PasswordTokenService`: a one-time link to
`/set-password` on the web app, whose origin is the first `CORS_ORIGIN` entry.

- **Creating an account** takes exactly one of `password` and
  `sendInvitation: true`, on `POST /users`, `POST /employees` and its batch, and
  (as `defaultPassword`) on the CSV and vCard imports. An invited account gets a
  random password nobody knows until its owner chooses one.
- **A new account always has a primary org unit**, since its manager decides the
  person's requests: `orgUnitId` if given, otherwise the unit of the first
  department in `departmentIds` that belongs to one; the units of the other
  departments are added as secondary memberships. With neither, the answer is
  `400`. The imports take one required `orgUnitId` for the whole file. Accounts
  provisioned by SSO are the exception: nobody is there to choose, so an
  administrator places them afterwards.
- **With email configured** the link is sent, and `invitationLink` is `null`.
  **Without it** the response carries the link once, for the administrator to
  hand over; self-service reset is then unavailable, which `GET /system/info`
  reports as `passwordResetAvailable: false`.
- **`POST /users/:id/password-link`** gives a person who cannot sign in a new
  link, handed over the same way. It follows the anti-escalation rules for
  writing accounts, and refuses the caller's own account with `403`. The old
  password and sessions keep working until the link is used: to lock out whoever
  holds an account, deactivate it.
- **An account created by an identity provider has no password** (`password_hash`
  is `NULL`): it gets no reset email, and a link or a password change answers
  `409`. One created before `password_hash` could be `NULL` has a random
  password nobody knows, cannot be told apart, and still gets links.
- **The token** is 256 random bits. `password_tokens` stores its SHA-256 hash,
  one row per person, so a new link replaces the earlier one. A reset link lasts
  `PASSWORD_RESET_TTL` (1 hour) and an invitation `INVITATION_TTL` (7 days). The
  email outbox stores only who the link is for: the worker creates the token
  when it sends the message. In the link it follows `#`, a part of the address
  browsers do not send, so it stays out of access logs.
- **Using a link** deletes the row in the same transaction that sets the
  password and ends every session, access tokens included, so of two concurrent
  uses exactly one succeeds. It does not sign the person in: a second factor still applies.
  An invalid, expired, replaced or used link, and one of a deactivated account,
  all answer the same 400. Changing the password or the email address of an
  account also drops its outstanding link.
- **A link that was handed over** also stops working when the account gains a
  role, in the transaction that grants it: whoever holds the link could
  otherwise sign in with that role. Granting a role the person already holds
  counts too, except in an account edit that leaves the roles as they were. The
  roles an account is created with do not cancel its first link, and no role
  cancels a link that was emailed, which only the owner of the address reads.
  Whoever grants the role can create a new link.
- **`POST /auth/password-reset/request`** answers before it looks the address
  up, so neither the body nor the timing tells whether an account exists. Both
  public endpoints allow 10 calls per 15 minutes per client address, and one
  email address can be asked for 5 times per 15 minutes.
- **In the web app** `/forgot-password` and `/set-password` are public pages. The
  login page links to the first only when `passwordResetAvailable` is true.
  `/set-password` reads the token once and removes it from the address bar. Both
  account forms and the CSV and vCard imports offer an invitation (the default) or an
  initial password, and show the link when it was not emailed. User accounts has
  **Send invitation** for an active account that has never signed in, and
  **Password link** for one that has.

On a phone with the native app the link opens in the browser: the app has no
universal links. The person signs in to the app with the new password.

### Importing files

- **CSV**: employees need the columns `email`, `firstName` and `lastName`
  and may add `role` (the name of a role; blank means the
  [default role](#anti-escalation)), `employeeId`, `phone`, `position` and
  `hourlyRate`; shifts need `scheduleId`, `departmentId`, `date`, `startTime`,
  `endTime`, `minStaff` and `maxStaff`, and take `breakMinutes`. Columns may be in any order.
- **Files of Excel**: the columns are separated by `;` when the header line has
  one outside quotes, as Excel saves them in Italian, Spanish, German or French,
  and by `,` otherwise. `21,50` is read as 21.5. The web app refuses a file that
  is not UTF-8 instead of importing garbled names.
- **A row is held to the schema of the single create endpoint**
  (`createUserBody`, `createShiftBody`), so an import accepts nothing the API
  would refuse. A shift must also fit its schedule and name an active
  department, as with `POST /shifts`. A CSV is imported whole or not at all:
  `400 IMPORT_INVALID` lists the first problem of each refused row in
  `error.details`, by the row number a spreadsheet shows. A vCard file instead
  skips the refused cards and names the reason of each.
- **No text of the database reaches the client**: a constraint a row violates is
  reported in the words of `toAppError`.
- **In the web app** employees are imported on the Employees page
  (`employee.manage`) and shifts on the Schedule page (`shift.manage`), in one
  dialog, `CsvImportModal`: a template to download, the file, and the refused
  rows. No page shows the ids of a schedule and its department, so the template
  for shifts holds those of the schedule chosen in the dialog.
- **A manager limited to one org unit** can import shifts and employees there,
  but no row may name a role (see [Anti-escalation](#anti-escalation)).

### Mobile client: token-based variant

The Capacitor mobile app (`mobile/`, wrapping the built `frontend/` bundle)
authenticates against the SAME `POST /auth/login` and `POST /auth/refresh`
endpoints as the web SPA, but cannot use the cookie-only model above as its sole
mechanism.

**Why it differs: the cross-origin WebView cookie-reliability problem.** The
mobile app's content is served from a local/custom-scheme WebView origin
(`capacitor://localhost` or similar) while API calls go to the real backend
domain — a cross-origin relationship from the WebView's perspective, where
`SameSite` cookie behavior and WKWebView/Android WebView third-party-cookie
handling are unreliable and vary by OS version. Relying on the cookie jar here
is a known fragile pattern in the Capacitor/Ionic ecosystem; the standard
mitigation (mobile OWASP guidance, and the Capacitor community) is to capture
the token values explicitly and hold them in the client, sending them back as
an `Authorization: Bearer` header instead of depending on the browser's cookie
handling.

**The mechanism is an explicit, additive opt-in — not a second set of
endpoints.** A request carrying `X-Client-Type: mobile` gets the SAME cookies
`/login` and `/refresh` always set, PLUS the raw `accessToken`/`refreshToken`
values in the JSON response body, so the two client types share one endpoint
rather than diverging into parallel auth implementations. Without that header
— every existing caller, including the web SPA — the response body is exactly
what it was before this existed; the cookie-only web contract does not change
at all.

`POST /auth/refresh` additionally accepts the refresh token from the
request body (`refreshToken`) instead of the cookie, but ONLY when
`X-Client-Type: mobile` is present; the cookie is still tried first even then
(harmless if the WebView happens to have it), and the web path never reads the
body at all. Rotation, reuse detection and revocation are enforced identically
either way — only where the token is read from differs.

**Storage on-device**: `frontend/src/services/mobileAuthStorage.ts` persists
the token pair via `@capacitor/preferences` and keeps an in-memory cache so
`getAuthHeaders` can attach `Authorization: Bearer` synchronously on every
request while running under `Capacitor.isNativePlatform()`. This is a
deliberate tradeoff: `@capacitor/preferences` is NOT
hardware-backed Keychain/Android Keystore encryption by itself on every
platform (Android backs it with SharedPreferences; iOS with UserDefaults, not
Keychain) — a plugin such as `capacitor-secure-storage-plugin`, which wraps
Keychain/Keystore directly, gives the harder guarantee and is not used: its
native pieces could not be built and verified end-to-end in the environment
this flow was written in.

**Not implemented**: biometric unlock (Face ID / Touch ID / Android biometric
prompt). The stored token is available to the app without a device-level
prompt. Such a gate would protect the on-device secret rather than
authenticate against the server a second time, so it is independent of this
section's contract.

### SSO federation (OIDC)

Enterprise identity-provider login alongside password auth: `sso_providers` (IdP configuration, administered via `POST/PUT/DELETE /sso/providers` behind `settings.manage`) and `sso_identities` (links a `(provider, IdP-subject)` pair to a local account). OIDC is the only supported protocol; SAML is not supported.

**Why a DB table, not `.env` credentials.** Email and push are "one account, one deployment" — a single `.env` credential is right for those. An organization can use several identity providers and change them, so an administrator configures them in Settings → Single Sign-On, the same way a policy or an employment contract is data rather than a deployment setting.

**Setting it up.** Set `SSO_SECRET_KEY` and restart, turn on the Single Sign-On module in Settings → Modules, add the provider in Settings → Single Sign-On, then register the callback address shown there at the provider. The login page then has one button for it. The mobile app offers only the password, because its session does not use the browser's cookies.

**Client secrets.** `SSO_SECRET_KEY` (64 hexadecimal digits, `openssl rand -hex 32`) encrypts every client secret with AES-256-GCM before it is stored. Without the key single sign-on is off: no provider is offered on the login page, and saving a client secret answers `409 SSO_NOT_CONFIGURED`. No response carries the secret. `hasClientSecret` says whether the server holds one it can read, and only the token exchange reads it. A `PUT` without `clientSecret` keeps the stored one, except when it changes `tokenUrl`: the secret is sent there, so it has to be entered again.

To change the key, set the new one, restart the backend and enter the client secret of each provider again; until then `hasClientSecret` is `false` and the provider is not offered. An upgrade from a version that stored them in plain text needs the same step (see "Upgrading to encrypted client secrets" in section 3).

**Why hand-rolled OIDC, not `passport`.** `passport`'s strategy model assumes `req.session`/`req.login()`; this application has no `express-session` anywhere — JWT cookies are the entire session model, by design — and every `sso_providers` row is a different IdP configuration resolved at request time, not a strategy registered once at startup the way passport expects. The actual protocol work (build the authorization URL, exchange a code, verify a JWT against a JWKS endpoint) follows the exact `fetch` + `AbortController` shape `WebhookWorker` already uses for its own outbound calls, kept in `SsoAuthService`.

**Why manual endpoint configuration, not `.well-known/openid-configuration` discovery.** Discovery is one more runtime network call and one more trust decision. An administrator configuring a provider already knows which IdP they're pointing at; typing the three URLs discovery would otherwise resolve is a modest extra step for a meaningfully smaller runtime attack surface, and every major IdP (Google, Microsoft Entra ID, Okta, Auth0) publishes them plainly.

**The flow** (`routes/authSso.ts`; `routes/authSession.ts` issues the session for it and for the password login):
1. `GET /auth/sso/providers` — public; lists active providers (id/name only, never the client secret) for a login page.
2. `GET /auth/sso/:id/login` — redirects to the IdP with a random `state` (CSRF) and `nonce` (ID-token replay protection), each set as a short-lived, path-scoped httpOnly cookie rather than server-side session state, since there is none.
3. `GET /auth/sso/:id/callback` — the IdP redirects the browser back here. Verifies `state` against the cookie, exchanges the code for an ID token, verifies the token, resolves the result to a local account, and issues the SAME `setAccessCookie`/`setRefreshCookie` pair `/login` issues on a password sign-in — this is a top-level browser navigation, not an XHR call, so it redirects to the frontend rather than returning JSON.

A failure of step 2 or 3 redirects to `/login?ssoError=<code>`, and the sign-in page says what to do next. The codes are `SSO_STATE_MISMATCH` (cancelled, or more than five minutes), `SSO_EMAIL_UNVERIFIED`, `SSO_ACCOUNT_INACTIVE`, `SSO_TWO_FACTOR` and `SSO_NO_ACCOUNT`; the page shows one general message for any other. The URL carries only the code. The backend log has the cause.

The callback address is `<first CORS_ORIGIN entry>/api/v1/auth/sso/<id>/callback`, whatever `Host` header the request carries, so it is right behind a proxy and on any port. `callbackUrl` in the provider responses gives it, to be registered at the identity provider. Sign-in works only when the API is served under the web app's own origin, as the proxy of the stack does, because the callback and its cookies belong to that origin.

**Security properties the ID-token verification depends on, stated explicitly:**
- Signature verified against the provider's OWN JWKS endpoint (`jwks-rsa`), with the algorithm PINNED to `RS256` rather than trusted from the token's own `alg` header — the standard defense against algorithm-confusion attacks.
- `iss` and `aud` verified against the configured provider, so a validly-signed token from a different client registration on the same IdP cannot be replayed here. A token with several audiences must also name this client in `azp`.
- `nonce` checked against the login attempt's own cookie — without it, a previously-issued, still-valid ID token could be replayed against a fresh login.

**The state/nonce cookies are `SameSite=Lax`, not `Strict`** — the one deliberate exception to this codebase's usual cookie policy. Every other cookie here is `Strict` (first-party XHR/fetch only), but this cookie must survive the trip TO the identity provider and back: a cross-SITE, top-level redirect FROM the IdP's own domain. `Strict` is never sent on a cross-site navigation, even a top-level GET, so a `Strict` state cookie would make every SSO login fail with a false "state mismatch" — indistinguishable from an actual CSRF attempt. `Lax` is sent on top-level cross-site GETs (exactly what an IdP redirect is) while still refusing it on a cross-site POST or embed.

**Account resolution** (`SsoAuthService.findOrCreateUser`), in order: (1) an existing `sso_identities` link — the ordinary returning-user case; (2) an existing local account matched by email — account linking, recorded as a link so future logins skip to (1); (3) a newly-created account, ONLY when the provider has `jit_provisioning_enabled` — an access-control decision an administrator opts into per provider, defaulting off, never assumed. A JIT-provisioned account has no password (it only ever authenticates through the IdP) and gets the provider's configured `default_role_id`, or the default role for new accounts (§5) if the provider has none. A role that holds `role.manage`, `user.manage` or `settings.manage` is refused as the default. An inactive account is refused at every branch: authenticating at the IdP does not override an administrator having deactivated the local account. An account with two-factor authentication is refused too, because the flow has no step that asks for the code. Its owner signs in with password and code.

Steps (2) and (3) require the ID token to carry `email_verified: true`; otherwise the sign-in is refused and no link is stored. Without this, whoever registers a colleague's address at the IdP would take over that colleague's account. The address must be the same except for letter case: the database column also ignores accents and trailing spaces when it compares, so the service checks again.

Microsoft Entra ID does not send `email_verified`, so its people would always be refused. An administrator can set `trustsEmails` on a provider to state that the organization controls every address in it. A token without the claim is then accepted. One with any value but `true` is still refused. The flag is off by default because it moves the check from the provider to the administrator: with it on, whoever can set an address at that provider can sign in as the account that has the same address.

### Model

The authorization model is **permission-based**. Application code checks permission **codes** (e.g. `schedule.manage`); roles are editable data bundles, not hard-wired concepts. There are no hardcoded role names in the application code.

```text
permissions  — fixed catalog of capability codes (cannot be added at runtime)
roles        — configurable named bundles (Administrator, Manager, Employee + any custom)
role_permissions — M:N, which permissions a role grants
user_roles   — user ↔ role grant, optionally scoped to an org-unit subtree, optionally time-bound;
               one per user, role and scope, so granting again replaces the expiry
```

`RbacService` owns all queries against these tables and is the only place where permission resolution logic lives.

### Using requirePermission in routes

```typescript
import { authenticate, requirePermission } from '../middleware/auth';

router.post('/', authenticate, requirePermission('schedule.manage'), handler);
```

The `requirePermission(code)` call must always come after `authenticate`. It returns 403 if the user's effective permissions (resolved at authentication time) do not include the code.

For finer-grained checks inside a handler (when the required permission depends on request data), use the exported helper:

```typescript
import { userHasPermission } from '../middleware/auth';

if (!userHasPermission(req.user, 'schedule.publish')) { ... }
```

### Permission resolution

`authenticate` middleware, on every request:
1. Verifies JWT → `userId`
2. Loads user from DB
3. Calls `RbacService.getEffectivePermissions(userId)` — union of all non-expired role grants + active delegations
4. Calls `RbacService.getUserRoles(userId)` — role assignments with scope
5. Calls `RbacService.getPermissionScopes(userId)` — for each permission, the org units it reaches (`null` is the whole organization)
6. Attaches `user.permissions`, `user.roles`, `user.permissionScopes` to `req.user`

By default this resolution runs on **every request**, so grants and revocations apply immediately. Deployments that accept a bounded staleness window can set `AUTH_PERMISSION_CACHE_TTL_MS` (default `0` = off) to cache the resolved auth context per user for that many milliseconds; role-grant endpoints call `invalidateAuthContext(userId)` so changes made through the API still apply immediately on the serving instance.

### Org-unit scoping

A role granted with `user_roles.scope_org_unit_id = X` gives its permissions over org unit X and its descendants. It does not change what the user's other roles reach: a role held for ward A neither extends to a ward another role covers, nor narrows a role held for the whole organization. A delegation carrying `scope_org_unit_id` limits the codes it grants the same way (§8).

**Scope is per permission.** `AccessPolicy.scopeFor(user, code)` (`services/access/AccessPolicy.ts`) is the caller's scope for one code: the union of the units of every role grant and delegation that carries it (`user.permissionScopes`; `null` = unrestricted, and a code the caller does not hold reaches nothing). Nothing else reads that field, so a permission can never act outside the grants that give it.

**Where a row lives.** Departments and org units are separate hierarchies bridged by `departments.org_unit_id`: a schedule, shift, assignment (through its shift) or cost plan is in scope when its department's org unit is; a person, their time-off requests and attendance records are in scope when any org unit they belong to (`user_org_units`) is; a loan is decided by its receiving unit, which may also end it once approved; a shift swap spans both assignments' units and an employee pairing both people, and each is reachable only when **both** are in scope; an on-call period or a shift template is in scope through its department; a policy exception through its target shift (or, for other targets, its requester). `department.manage` granted for a unit reaches the departments of that unit; granted for the whole organization, it reaches only those its holder heads, and `settings.manage` reaches the rest. A department whose org unit is `NULL` is reachable only by unscoped callers — which is why a scoped manager cannot create a department in no org unit. A **person** in no org unit is likewise reachable only by unscoped callers — "in no unit" is not "in mine" — with one explicit opt-in for account creation and placement: a scoped manager may add such a person to their own org unit (`POST /org/units/:id/members`) or to a department in their scope (`POST /departments/:id/users`), and may edit such an account through the anti-escalation guard below, which keeps its permission-subset rule. Every other write about a person — preferences, contract assignment, skills, on-call, shift assignments, pairings, loans — answers 404 for an unassigned person to a scoped caller. A loan must also lend a member of its source unit (`400` otherwise). An approved loan lets the receiving unit put the person on its shifts on the days of the loan only (`scope.place`, `AccessPolicy.placementChecker`): on any other day, and for anything else about the person, the answer stays `404` (#1196).

**How routes declare it.** Routes keep `requirePermission` and add a declaration from `middleware/accessScope.ts` after their `validate*` middleware — `scope.reach('schedule.manage', 'schedule', 'params.id')` for a row, `scope.ownerOr('assignment.manage', 'assignment', 'params.id')` where the owner passes without the permission, and `scope.place('assignment.manage', 'body.shiftId', 'body.userId')` for a person being put on a shift. Ids named in request bodies are declared the same way (`body.shiftId`, `body.userId`, `body.departmentId`, `body.assignments[].shiftId`), so a record cannot be created in, or moved into, another unit — this covers `POST /users` and `POST /employees` (`departmentIds`, `orgUnitId`), both account imports (`orgUnitId`), department writes (`PUT /departments/:id` with a new `orgUnitId`, `POST /departments`, adding or removing a department member), and `POST /import/shifts`, which requires `shift.manage` and checks every CSV row's schedule and department before writing anything. On-call periods (create, edit, delete, assign), shift templates, a person's contract assignment and preferences, employee pairings, and the decisions on policy exceptions are scoped the same way. An id list is resolved in chunks of 1,000, so a large import stays far below MySQL's placeholder limit. A guard reading a value that has not been parsed yet, or that is not an id, fails closed with a `500` rather than checking nothing. All ids at one path cost one query; batch endpoints with one outcome per row resolve the whole batch once and check each row against it. List and aggregate endpoints (schedules, shifts, assignments, employees, accounts, departments, time-off, attendance, loans, cost plans, pairings, policy exceptions, reports, the dashboard, the timeline and the aggregate calendar feed) pass `scopeFilter(user, code)` (or `scopeFor`) to the service, and an empty scope matches no rows.

**A draft is hidden by its state, not by a permission.** Every employee holds `schedule.read`, so a schedule that was never published (a draft, or a draft archived without publishing) is shown only to holders of a planning permission (`schedule.manage`, `schedule.publish`, `schedule.optimize`, `shift.manage`, `assignment.manage`) in the units where they hold it. `AccessPolicy.draftUnits(user)` returns those units and `AccessPolicy.visibleSchedule(...)` is the SQL condition that the schedule, shift and assignment lists, the timeline, the dashboard and the aggregate calendar feed all use. A single row is checked by the same guards as its scope, so a hidden draft answers `404`, and so do confirming, declining and swapping an assignment on it. The personal and department calendar feeds, shift swaps, department shift counts and the shift linked to a clock-in use published schedules only, for everyone.

**Out of scope is `404`, not `403`.** An out-of-scope row — in the path or in the body — gets exactly the response a missing one gets, so a scoped caller cannot enumerate other units' ids or learn which unit owns them. `403` stays for what the caller already knows about themselves: lacking the permission, or acting on someone else's record without the authority to.

Every mounted operation's permission, ownership and scope rule is declared in `backend/src/__tests__/integration/authorizationMatrix.ts`, and `authorization.integration.test.ts` holds the real app to it for an Administrator, a scoped and an unscoped Manager, an Employee, a delegatee and an unauthenticated caller — including other units' ids in paths and bodies. A route (or a method on it) without an entry fails that suite, every `unit` operation must be probed with another unit's ids, every `filtered` one list-probed, every `self` one on an id tried on someone else's row, every permission checked in a handler tried without it, and `org` and `shared` entries must state their reason. `shared` is allowed only on reads, and a signed-in operation with no route gate that is neither self-service nor owner-decided must declare the codes its handler checks.

`RbacService.getDescendantOrgUnitIds(rootId)` uses a single `WITH RECURSIVE` CTE. No N+1 queries.

### Permission codes

The last column is what a new installation grants; roles can be changed afterwards.

| Code | Capability | Default roles |
|---|---|---|
| `employee.read` | View staff records, skills and contracts | Administrator, Manager, Employee |
| `employee.manage` | Create, change and deactivate staff records, their skills, unit members and pairing rules | Administrator, Manager |
| `schedule.read` | View schedules, shifts and on-call periods | Administrator, Manager, Employee |
| `schedule.manage` | Create, change, duplicate, archive and delete schedules | Administrator, Manager |
| `schedule.publish` | Publish a schedule and decide a re-plan | Administrator, Manager |
| `schedule.optimize` | Run the optimizer | Administrator, Manager |
| `assignment.manage` | Manage shift assignments | Administrator, Manager |
| `shift.manage` | Manage shift templates and shifts | Administrator, Manager |
| `department.read` | Required by no operation: reading a department depends on belonging to it or managing it | Administrator, Manager, Employee |
| `department.manage` | Manage departments, their members, geofences and kiosks | Administrator, Manager |
| `org_unit.read` | View the org tree | Administrator, Manager, Employee |
| `org_unit.manage` | Manage the org tree and its public holidays | Administrator |
| `oncall.manage` | Manage on-call periods | Administrator, Manager |
| `policy.read` | View policies and compliance presets | Administrator, Manager, Employee |
| `policy.manage` | Manage policies and apply presets | Administrator, Manager |
| `policy.approve` | Decide policy exceptions | Administrator, Manager |
| `approval.manage` | Configure approval workflows | Administrator |
| `delegation.manage` | Create delegations of one's own permissions | Administrator, Manager |
| `delegation.self` | The same, for a role that should delegate its own authority without administering delegations | Administrator |
| `loan.request` | Ask for an employee loan | Administrator, Manager |
| `loan.approve` | Decide employee loans | Administrator, Manager |
| `timeoff.approve` | Decide time off, and record absences for others | Administrator, Manager |
| `shiftswap.approve` | Decide shift swaps | Administrator, Manager |
| `preferences.manage` | Manage the preferences, contracts and leave entitlements of others | Administrator, Manager |
| `timeline.read` | View the timeline of one's own org units | Administrator, Manager, Employee |
| `timeline.read_all` | View it beyond the org units one belongs to | Administrator, Manager |
| `attendance.read` | View the attendance, timesheets and cost estimates of others | Administrator, Manager |
| `attendance.approve` | Decide, add and correct attendance records, and close periods | Administrator, Manager |
| `report.read` | Reports (also gates the dashboard's monthly labor cost and cost-plan comparison, and widens the dashboard from the caller's own org units to the permission's scope) | Administrator, Manager |
| `report.manage` | Create, edit and delete cost plan targets | Administrator |
| `audit.read` | Audit logs (including the dashboard recent-activity feed) | Administrator, Manager |
| `user.read` | View user accounts and the directory | Administrator, Manager |
| `user.manage` | Manage user accounts, their roles and their directory fields | Administrator, Manager |
| `user.read_all` | List every account in the permission's scope; without it a manager gets a department-scoped list | Administrator |
| `settings.manage` | System settings, modules, webhooks, identity providers, employee field rules and replaced texts | Administrator |
| `role.manage` | Roles and their permissions | Administrator |
| `responsibility.read` | View the responsibility matrix | Administrator, Manager |
| `responsibility.manage` | Manage the responsibility matrix | Administrator, Manager |
| `payroll.manage` | Required by no operation; a field policy can name it | Administrator |
| `privacy.manage` | Export and erase the personal data of anyone | Administrator |

### Anti-escalation

One rule, enforced by `UserAuthorityService` on every surface that writes accounts — `/users`, `/employees` (single and batch), `POST /import/employees`, `POST /directory/import-vcard` and the directory-field writes under `/directory/users/:id/fields`:

- **Granting roles**: an actor cannot assign a role containing a permission they do not hold. Imports name roles (`role` column, `X-ROLE` field); the names are resolved and checked for the whole file before anything is written. Changing one's own roles is always refused. Grants made through these surfaces are organization-wide, so an actor whose own roles are scoped to part of the organization cannot grant roles here at all.
- **The default role**: an account created without `roleIds` (the Employees page, `POST /users`, a new SSO account whose provider has no default role), imported from a CSV row without a `role`, or imported from a vCard that names no known role in `X-ROLE`, gets the role marked as default, organization-wide. It is `Employee` until an administrator picks another in Roles & Permissions (`PUT /roles/:id` with `isDefault: true`), and it cannot be deleted while it is the default. An administrator chose it, so a scoped actor may create such an account, but the actor must hold every permission of that role (`403` otherwise). `roleIds: []` still creates an account with no role. Permissions add up, so this role also undoes the limit of a role given later for one unit: revoke it to limit the account to that unit (the Roles page warns about it).
- **Writing accounts**: an actor cannot update, deactivate or delete another account whose effective permissions are not a subset of their own (so a Manager cannot get a password link for an Administrator or strip their roles), and a scoped actor can only write accounts belonging to an org unit inside their scope for the surface's permission (`user.manage` or `employee.manage`, delegation scopes included) — or to no unit at all, such as one provisioned by SSO, which this guard is the one place to edit. Nobody can deactivate their own account (`400`).
- **Department membership** (`departmentIds` on `PUT /employees/:id` and `PUT /users/:id`): the list replaces the departments of the person. Every department added or removed must be inside the actor's scope (`404` otherwise); memberships that stay as they are are not checked.
- **Org-unit membership** (`/org/units/:id/members`): the unit must be inside the actor's `employee.manage` scope, and so must the person — or the person belongs to no unit yet — the placement opt-in (the permission-subset rule still applies).
- Holders of `role.manage` are exempt from both, except the self-role and self-deactivation rules — scope included, since `role.manage` already admits `/roles/users/:id`, which assigns any role organization-wide. Refusals are `403 FORBIDDEN`; an account outside the actor's scope is `404`, as for any out-of-scope row.
- Not covered: comparing the *breadth* of a target's own scope with the actor's. The Employee role is unscoped by default, so a per-permission comparison would refuse every scoped manager every employee.

---

## 6. Scheduling engine

Two engines produce schedules: a Python OR-Tools CP-SAT solver (optimal) and a
TypeScript greedy solver (fast, best-effort). The optimum is attempted by
default; when Python is unavailable the greedy solver runs automatically, but
that fallback is **always signalled, never silent** (see below).

### Engine selection

| `OPTIMIZATION_ENGINE` env value | Effect |
|---|---|
| `or-tools` (default) | Optimal CP-SAT Python solver; a **signalled** greedy fallback on any failure (`engine: "greedy"`, `degraded: true`, reason) |
| `greedy` (alias `javascript`) | Greedy draft solver on purpose (`engine: "greedy"`, `degraded: false`) |

Every generation result — the synchronous `200` body and the job `result` —
reports `engine` (`"or-tools"` or `"greedy"`) and `degraded`. `degraded: true`
means the optimum was requested but the run fell back to greedy, so the output
is a draft; the UI surfaces this prominently and a warning is logged. This makes
it unambiguous whenever a schedule is a draft rather than the optimum.

With `engine: "or-tools"` the result also carries `solverStatus`: `OPTIMAL` is
proven, `FEASIBLE` is the best schedule found when the time limit stopped the
search, and `optimalityGap` is its relative distance from the best objective
still possible. Every result lists `understaffedShifts`,
`qualifiedStaffShortfalls` and `overCommittedEmployees`, measured on the plan
after the compliance check below (#980). The Schedule page does not show that
list: each schedule card names the coming shifts below their minimum staff from
the live shifts, so the list survives a reload and follows later assignments.
To a user who may assign people it also names whoever is on a coming shift
without a skill that the shift or a policy requires on its day, for example
because the skill ended after they were assigned, and the staffing of the shift
marks them (`GET /assignments?lacksSkill=true`). The list reads the conditions of
`services/requiredSkills.ts`, the ones a new assignment is refused by. Nobody is
taken off a shift for it.
Below them, for a user who may optimize the schedule, a list says which soft
rules it breaks and for whom. It is read when it is opened: `GET
/schedules/:id/soft-rule-breaches` judges the live assignments, whatever engine
or person made them, and costs as much as loading a generation. The minimum
weekly hours of a contract are judged for everyone who could be assigned, also
with no shift at all, in each week from Monday to Sunday that lies wholly inside
the schedule and the contract, with their work on every schedule but the
competing drafts of the same department. Approved leave does not lower the
minimum of its week.

**Every run is checked again before anything is persisted or proposed** (#963,
#987). Both engines are held to the validator, which proves only that they obeyed
the problem they were given; this check guards against the problem itself having
left out work, and against people being booked while the solver ran. So it reads
nothing the problem was built from: `generatedScheduleCompliance.ts` hands
everything the run would add to `findUnplaceable` (`services/placement.ts`), which
reads the shifts, the people, the seats taken and every active
assignment within 14 days, resolves limits through WorkingTimeLimitsService on the
candidate's own date, and refuses whoever is inactive, absent, without a skill that the
shift or a policy requires on that day, already on the shift, on another shift at that time, over its capacity, or
past one of ComplianceEngine's rules. The same check decides replan
proposals, swaps and shift edits, with **one difference for a plan**: rows on a
same-department schedule that never happened (a draft other than this one and its
chosen predecessor, or an archived schedule never published) are excluded, since a
department's drafts are alternative versions of a period and at most one happens.
On a published schedule its own open rows are excluded too, as its proposal
replaces them; its completed rows count, because nothing replaces a worked shift. A
draft is checked in the transaction that writes it, with its shifts and
people locked. The schedule is locked as well: if it was published while the solver ran,
the run ends in `409 CONFLICT` with nothing written, because a published schedule
changes only by an approved proposal (#1222); generating again makes one. An
assignment the check refuses is **withheld**, never written, and the run
reports `degraded: true` with a `degradedReason` naming the first five (user,
shift, rule), logs the first twenty with the total, and counts each on
`optimization_withheld_assignments_total{rule}`. Withholding was chosen over
refusing the whole schedule: removing work can never create a working-time
violation, so the result is always legal and loses only coverage — the accepted
failure mode of a best-effort engine — whereas refusing would turn one bad pairing
into an empty result for the planner. An engine that returns a shift or person it
was never given is not a compliance case but an engine fault: the run fails with
`OPTIMIZATION_FAILED` and nothing is written.

**One generation per schedule at a time.** `AutoScheduleService.generate` holds the
MySQL named lock `schedule-generate-<id>` (hashed with the database name, since lock
names are server-wide) from load to persist; a second caller —
the synchronous path, a queued job, or both — gets `409 CONFLICT` at once instead of
a duplicate solve that would stack on the first. A named lock rather than
`SELECT … FOR UPDATE`: it belongs to a connection, not a transaction, so nothing
keeps a transaction open across a solve, the server releases it if the holder
dies, and it holds across replicas.

`coveragePercentage` is the filled share of the required seats (the sum of
`minStaff`), rounded down: one person on a shift that needs three is 33. On a
re-run of a draft it counts the rows the draft already held
as well as those the run created — it describes the schedule, not the run.

Install the Python solver in a virtual environment (the backend spawns `python3`
from `PATH`, so start it from a shell where the environment is active):

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r backend/optimization-scripts/requirements.txt
python3 backend/optimization-scripts/schedule_optimizer.py --help
# 'or-tools' is already the default; set OPTIMIZATION_ENGINE=greedy to force draft mode
```

**Container image**: the backend image contains the solver, in a virtual
environment first on `PATH`, so the Compose deployment runs CP-SAT. Compose
forwards `OPTIMIZATION_ENGINE` and `OPTIMIZATION_TIMEOUT` from `.env`. The image is
Debian bookworm, for the Python 3.11 and glibc that CI runs the parity suite on.
`scripts/smoke-deploy.sh` fails unless the deployed stack returns
`engine: "or-tools"` and `degraded: false`.

### Constraint parity between the engines

The hard scheduling constraints (staff cap, no double-booking, minimum rest,
declared unavailability, required skills, daily-hours cap, rolling weekly-hours
cap, average weekly hours, and maximum consecutive days — all accounting for shifts held on other
schedules) are defined **once**, declaratively, in
`backend/src/optimization/constraintValidator.ts`. That validator is the single
source of truth for what a legal schedule is. The parity suite
(`backend/src/__tests__/optimizer.parity.test.ts`) runs **both** engines against
the same fixtures and asserts each output satisfies that one definition, so any
divergence between the two engines becomes a failing test instead of a silent
production difference. In CI the CP-SAT half is mandatory (`REQUIRE_ORTOOLS=1`);
locally it self-skips when OR-Tools is not installed. Coverage is deliberately
not treated as a hard violation (the greedy is best-effort and may leave a shift
short where CP-SAT would prove infeasibility); it is reported separately.

Fixed fixtures only test the shapes their author thought of, so a seeded
property suite (`backend/src/__tests__/optimizer.properties.test.ts`) runs both
engines on random small instances — at most 6 employees, 3 days and 8 shifts,
with half-hour boundaries, overnight shifts, external assignments on either
side of the period, unavailability (including the day after an overnight
shift), skills and levels, pairings, and per-employee daily/weekly/consecutive
caps. It asserts that neither engine breaks a hard rule, that every assignment
pairs an eligible employee and shift, that the same seed gives the same instance
and the same greedy schedule, and that CP-SAT, when it proves optimality, fills
at least as many seats as the greedy. The seed is fixed by default and
overridden with `TEST_SEED`; a failure prints the seed, the instance index and
the instance shrunk to the parts that still fail, as an `OptimizerFixture`
literal for `optimizerFixtures.ts`. Its CP-SAT half sits behind the same
`REQUIRE_ORTOOLS` gate as the parity suite.

The validator and both engines total shift durations in exact minutes
(`shiftMinutes` in `backend/src/optimization/shiftTime.ts` and `_shift_minutes`
in the solver) and compare those totals with the daily and weekly caps; minimum
rest is compared on exact timestamps. CP-SAT, an integer solver, used to model
whole hours, so an 08:00–16:30 shift fit an 8h cap and 10.5h of required rest
was read as 10h; the validator and the greedy used hours rounded to a tenth per
shift, so three 2h40 shifts — exactly 8h — summed to 8.1h. Rounded hours
(`shiftHours`) remain only for displayed figures such as an assignment's
`hours`. `ComplianceEngine`, which checks single manual assignments outside the
engines, totals the same exact minutes against the weekly cap (#922): it used
to sum hours rounded per shift, so a manual assignment of a third 2h40 shift was
refused at 8.1h that auto-scheduling, counting minutes, would have made.

**Working-time limits are resolved per employee, by the same resolver
`ComplianceEngine` uses.** Weekly hours, consecutive days and minimum rest come
from `WorkingTimeLimitsService`, and every employee in the problem carries their
own `max_hours_per_week`, `max_consecutive_days` and `min_hours_between_shifts`.
The rule, per limit:

- **A GLOBAL `policies` row (`max_hours_week` / `max_consecutive_days` /
  `min_rest_hours`) is a legal ceiling.** The employment contract and
  `user_preferences` may only tighten it — the lower cap, the longer rest —
  never loosen it. A preference is the person's wish and a contract the
  employer's terms; neither waives a rule the organization adopted, often a
  jurisdiction's, applied as a preset. "First match wins" left #883 open for
  two of its three limits: `user_preferences.max_hours_per_week` /
  `max_consecutive_days` are `INT DEFAULT 40 / 5`, `PreferencesService` writes
  40/5 into every row it creates, and the demo seed creates one for everyone,
  so a 36h / 4-day policy reached nobody who had a preferences row. A stricter
  personal value is still honoured.
- **The contract and the preference are one personal layer, contract first**:
  the preference speaks only where no contract states the limit, and the
  policy ceiling is applied to that one value. Treating them as separate
  layers (the tightest of all three) made the preference row's 40h / 5-day
  defaults binding wherever a policy existed: under the EU preset (48h,
  6 days) a 48h / 6-day full-time contract resolved to 40h / 5, so applying a
  looser preset silently tightened everyone.
- **With no policy value**, the contract, then the preference, then
  `system_settings` (`scheduling.*`, by default 40h, 5 days, 8h) — a fallback,
  not a rule anyone adopted.
- **The layer that decided is part of the answer.** `GET /preferences/:userId`
  returns what is stored for the person and, for today, each limit with its
  source. The Employees page shows both in the dialog where a manager with
  `preferences.manage` edits the weekly hours and consecutive days of a person.
- **A contract covering only part of the period** governs only that part:
  the tighter of its value and what applies without it is used for the whole
  period, the same conservative choice the contract resolver makes between two
  contracts (`EmploymentContractService.resolveForPeriod` reports which users'
  contracts cover the whole period). An 8h-rest contract ending on the 15th
  used to set the rest for the whole month.
- **The limits only a contract states** (daily cap, days off, minimum weekly
  hours) have no value to combine with on the other days, so the problem carries
  them with the contract's dates (`contract_terms`) and the validator and both
  engines apply them only inside those dates. `ComplianceEngine` checks the daily
  cap too, on the day of the candidate (#1202). A rest window is judged when the
  contract covers all seven of its days. Neither engine aims at the minimum
  weekly hours; the list of soft rules a schedule breaks (`GET
  /schedules/:id/soft-rule-breaches`) says who is below it.

`ComplianceEngine` (manual assignments and swaps) follows the same rule through
the same resolver, over the candidate's day. The problem states no
problem-wide limit. It used to: `buildOptimizationProblem` set 8h of rest for
everyone and the loader read `COALESCE(preference, 40)` / `COALESCE(preference,
5)`, so an 11h-rest contract got 9h turnarounds that `ComplianceEngine` then
flagged (#838), and an organization that applied the EU preset still got 8h
rest from every generated schedule (#883). A manual assignment and a generated
one are now judged against the same number. The validator's `minRestHoursFor`
defines the precedence for a problem stated by hand (the employee's value, then
`constraints.min_hours_between_shifts`, then 8h); the greedy calls it, and
CP-SAT's `_rest_minutes` mirrors it, building its conflict cliques once per
distinct rest value.

### Staffing suggestions (seasonal baseline)

`DemandForecastService` (`backend/src/services/DemandForecastService.ts`)
suggests a `min_staff` for the schedule editor from recent history — a
statistical seasonal baseline, not a model. For a department, weekday and
exact start/end time window, it averages how many distinct employees actually
worked matching shifts on **PUBLISHED** schedules (a draft is not what
happened) over the last `FORECAST_LOOKBACK_WEEKS` (12, a code constant), rounding
the average up. When there is no matching history, it falls back to the
matching active shift template's own `min_staff`, or to `1` if neither exists
— and always reports `basedOnOccurrences`, so the caller can tell a measured
suggestion from a fallback.

`GET /shifts/staffing-suggestion?departmentId=&date=&startTime=&endTime=`
(requires `schedule.read`) returns `{ suggestedMinStaff, basedOnOccurrences,
lookbackWeeks }`. The schedule editor shows this as a non-blocking hint next
to the min-staff input ("Suggested: 4 staff, based on 8 past occurrences") —
it is never auto-filled, so it cannot silently override what a planner typed.

### Running optimization as a background job

Optimization can run for minutes, so it executes as a **background job** when
Redis is available (`backend/src/services/OptimizationQueue.ts`, BullMQ):

- `POST /schedules/:id/generate` enqueues the solve and returns
  `202 { jobId }` immediately instead of holding the request open. While a
  cancelled run of the schedule is still stopping it answers `409 CONFLICT`
  (#1223): returning that job would hand the caller a run that ends cancelled.
- `GET /schedules/:id/optimization` reports the job `state`, `progress`,
  `overdue` (running for more than twice `OPTIMIZATION_TIMEOUT`: stop polling)
  and `result`.
- `DELETE /schedules/:id/optimization` cancels the job: `200` when it
  had not started (it is removed), `202` when it is running (it is asked to
  stop, and ends in state `cancelled`), `409 OPTIMIZATION_NOT_CANCELLABLE`
  when it already completed or failed, `404` when there is none. The generate
  dialog has a **Stop generation** button while there is a job to stop.
- Progress is also pushed over the SSE stream as `optimization.progress`,
  `optimization.completed`, `optimization.failed` and
  `optimization.cancelled` events.

**Cancelling a running job is cooperative** (#966). BullMQ refuses to remove
a job "locked by another worker", which used to answer 500, and removal would
not stop a solve running in a worker process anyway — possibly on another
replica. The request is a Redis key (`optimization:cancel:{jobId}:{timestamp}`;
the timestamp keeps a late request from cancelling the next run, which reuses
the job id) that the worker running the job checks every 500 ms; on seeing it,
the worker aborts
the run's cancellation signal, carried to the engines through
`AsyncLocalStorage` (`optimization/cancellation.ts`) rather than as a
parameter through every layer, the way the request id travels. The CP-SAT
child is killed, the greedy engine stops between shifts, and neither falls
back to the other — a fallback would produce, for the caller to persist, the
very schedule that was cancelled — so the run rejects before anything is
written and the job fails with the cancellation reason, which the status
endpoint reports as `cancelled`. A run whose solve had already finished when
the request arrived is past that point and completes. BullMQ's own
`Worker.cancelJob` was rejected because it only reaches a job held by the
worker object it is called on, i.e. only when the request happens to land on
the replica running the job.

The job id is deterministic per schedule (`schedule-{id}`; BullMQ rejects `:` in custom ids), so a second
generate while one is in flight returns the same job rather than starting a
competing solve, and the worker runs one solve at a time. Without Redis the
endpoint falls back to running the optimizer synchronously and returns `200`
with the result.

**When Redis goes away** a request gives the queue two seconds to be read and two
to be written (`QUEUE_ANSWER_MS`, #970); BullMQ's own connection would wait for as
long as the outage lasts. The status and the cancellation answer
`503 SERVICE_UNAVAILABLE`, and the Schedule page keeps polling through it;
after a minute of nothing else it says that the state is unknown and to look again
later.
Generate runs in process when the queue does not answer its first read, as
nothing can have been queued yet, and answers `503` after that. Failing fast with
BullMQ's `enableOfflineQueue: false` was rejected: a queue created while Redis is
away would then never recover.

### Greedy TypeScript solver (`ScheduleOptimizer.generateGreedySchedule`)

Entry point: `backend/src/optimization/ScheduleOptimizerORTools.ts`  
Called by: `AutoScheduleService.generate` → `ScheduleOptimizationOrchestrator.generateOptimizedSchedule`

**Algorithm**: O(shifts × employees). Shifts are sorted earliest-first; for each shift the first employees that pass all constraints are selected up to `min_staff`, those who prefer the shift first, those who avoid it last and, among equals, whoever holds the smallest share of their contracted hours. Skills and absences are checked first, and the rules that read the shifts already held only until the shift is full. When preferences leave more places unfilled than the plan made without them, that plan is returned instead.

**Constraints enforced (in evaluation order inside `evaluateCandidate`)**:

| # | Constraint | Source of truth |
|---|---|---|
| 1 | Staff cap | `shift.max_staff` — never exceeded |
| 2 | No double-booking | Absolute-time overlap (overnight-aware, across day boundaries) |
| 2b | Minimum rest between shifts | The employee's own `min_hours_between_shifts` (else the problem-wide one, else 8h), across day boundaries |
| 3 | Declared unavailability | `user_unavailability` rows: whole days expanded to dates; for an absence of some hours, the shifts of the schedule that overlap it |
| 4 | Skill requirements | `shift_skills` join; employee must hold every required skill, valid on the day the shift starts |
| 4b | Skill policies and lapsed skills | `emp.barred_shift_ids`: shifts a `skill_required` policy keeps the person off, unless an exception was approved, and shifts that require a skill the person holds but not on that day |
| 5 | Daily hours cap | The `max_hours_per_day` of the contract in force that day (`emp.contract_terms`), else `max(8, emp.max_hours_per_week / 5)` |
| 6 | Weekly hours cap | Any 7 consecutive days ≤ `emp.max_hours_per_week`, and the averages over several weeks in `emp.average_hours` |
| 7 | Max consecutive days | Longest run of worked days ≤ `emp.max_consecutive_days` |

Constraints 2, 2b, 5, 6 and 7 also account for shifts the employee already holds
on **other** schedules (`existing_assignments`), so back-to-back schedule periods
cannot jointly bust a limit each satisfies alone. **Which** other schedules count
is a decision, not a sweep: every live assignment within ±14 days on any other
schedule **except a draft of the same department** — those are competing
generations of a period, at most one of which will happen — unless that draft is
the schedule this one explicitly continues from (`previous_schedule_id`). Another
department's draft counts (#963): it is a second unit planning the same person —
a loan, or someone in two departments — and counting only published schedules let
two units' drafts give a loaned person 8 h of rest under an 11 h limit. An archived
schedule counts when it was ever published (`published_at` set) or belongs to
another department: archiving accepts drafts too, and a discarded same-department
draft must not constrain the generation that replaced it. This is the set
ComplianceEngine judges a manual assignment against, less the same department's
schedules that never happened — the same exclusion the check before persisting makes.

**Work already on the draft being generated is fixed work.** Each live assignment
on the schedule enters the problem as an `existing_assignment` of its holder and
as a seat taken on its shift (`min_staff`/`max_staff` lowered), so the run fills
only what is still open. The solve used to ignore these rows while the draft path's
`INSERT IGNORE` kept them, so a manual assignment was invisible and a second
`generate` stacked a whole second solution on the first — each compliant alone,
the union giving people 0 h of rest from a night shift into a morning and 64 h
weeks. Replacing a draft's unpinned rows on every run was rejected: nothing tells
an earlier run's row from one a manager made by hand, and silently deleting manual
work is the worse failure. A published schedule is different — its re-solve
proposes a whole replacement set, so its rows are the pinned commitments the
solver weighs instead. Held people also count toward the shift's "at least N at
level L" requirements (#974): each requirement is lowered by the holders who meet
it — the skill at that level or above, an unrecorded level reading as 0 — and
dropped when they meet it fully, the same way the seats are lowered, so the
validator and both engines keep enforcing "N qualified among the people this run
assigns" and only the open N changes. Pairing rules need identities rather than
a count, so each shift also lists its holders (`held_employee_ids`), and the
validator and both engines treat them as present (#1011): a trainee may join a
shift their supervisor already holds, and nobody joins one held by a person they
must be kept apart from.

The predecessor exception exists because a monthly schedule is consequent on the one before it, and
when several generations cover the same period — an abandoned one alongside the
one that happened — which is the predecessor is the manager's judgement:
`GET /schedules/:id/predecessor-candidates` lists them, `PUT /schedules/:id`
records the choice (**Previous schedule** in the form that edits a schedule), and leaving it null resolves the default, the most recent
published schedule for the department ending before this one starts. Fairness crosses this boundary too, by a different route: each employee arrives with a **carried equity load** over the previous 90 days, read from published schedules only. Without it "weekend work is spread evenly" was true of every month in isolation and could be false of the year — the same person could take the unpopular end every month with nothing in the objective noticing, as long as each month was internally balanced. What is carried is a **deviation from the average of the people being scheduled**, not a raw count: raw totals make someone who joined mid-period look as though they had never worked a weekend, so they are chosen for the next ones until they catch up, which is a penalty for having been hired later. The values are normalised to be non-negative, which changes nothing the solver optimises because `max − min` is invariant under adding the same constant to every load, and spares both engines a negative lower bound on every load variable. Ninety days is a chosen number, not a derived one: long enough that a heavy month is compensated within the window, short enough to be explainable to the person it affects. A calendar quarter was rejected because it resets — whoever took every weekend in March would be level again on 1 April. This exact set is the canonical
definition in `constraintValidator.ts`, and the Python CP-SAT engine enforces the
same set as hard constraints — the parity suite keeps the two aligned.

**How to add a new constraint**:

1. Add the rule to `constraintValidator.ts` first — it is the single source of truth.
2. Add any needed state tracking in `generateGreedySchedule` (e.g. a new `Map`) and the check to `evaluateCandidate(emp, ctx)` — the method is pure; no DB calls allowed there.
3. Add the matching hard constraint to `schedule_optimizer.py`.
4. Extend the fixtures/assertions in `backend/src/__tests__/optimizer.parity.test.ts` so both engines are verified against the new rule.

**Known limitations**:
- No backtracking: a locally greedy choice can block a later shift from being staffed. The CP-SAT path solves this globally, which is why `or-tools` is the default and greedy is a signalled draft/fallback.
- Employee ordering within the candidate list is deterministic (shift preferences, then the share of contracted hours already held, then input order). That spreads the work as it goes but guarantees no balance. Workload balancing is a soft objective in **CP-SAT only**: the greedy has no global view of the schedule when it places each assignment, so it cannot balance without backtracking, and this difference is signalled rather than hidden — a greedy result carries `engine: "greedy"`. (This line previously made the same claim while no such objective existed at all; it does now.)

### Python CP-SAT solver (`schedule_optimizer.py`)

Entry point: `backend/optimization-scripts/schedule_optimizer.py`  
Bridge: `ScheduleOptimizer.optimize()` serializes the problem as JSON, spawns `python3` via `child_process.spawn`, and parses the JSON response from stdout.

**Failure handling**:

| Failure mode | Behaviour |
|---|---|
| `python3` not found (ENOENT) | `spawn` emits `error` → `optimize()` logs a warning and falls back to greedy |
| Exit code 2 (the script's `ERROR` JSON, e.g. an objective that would overflow) | Rejected promise → `optimize()` logs a warning and falls back to greedy |
| Exit code 1 with status `INFEASIBLE`, `UNKNOWN` (time limit, no solution) or `MODEL_INVALID` | No schedule in the result → `optimize()` logs a warning and falls back to greedy; the reason names the status |
| Status `FEASIBLE` (time limit, best schedule found so far) that leaves more required places unfilled than the greedy schedule | `optimize()` returns the greedy schedule; the reason gives both counts. Seats and qualified staff count alike, as in the solver's objective, and on a tie the solver's schedule is kept |
| Any other non-zero exit code | Rejected promise → `optimize()` logs a warning and falls back to greedy |
| Timeout (`OPTIMIZATION_TIMEOUT` ms, default 300 000 ms) | SIGTERM → SIGKILL after 5 s if the process has not exited → `optimize()` falls back to greedy |
| The child exits before reading the problem (e.g. `python3` without ortools), so writing it fails with `EPIPE` | Handled on stdin → `optimize()` falls back to greedy. Unhandled, the stream error was thrown as an uncaught exception and took the backend down (#836). The error is recorded and the run settles on the child's `close`, so the degraded reason is the child's own stderr (`ModuleNotFoundError: No module named 'ortools'`), not the `EPIPE` that nearly always reaches Node first; a 2 s timer terminates the child and settles with the `EPIPE` only if it does not exit. A crash reason is the last 500 characters of stderr; on exit 0 with unreadable stdout it is the parse error, not the progress log |
| stdout beyond 64 MB | The process is terminated → `optimize()` falls back to greedy. Only the last 64 KB of stderr is kept, as the reason for a crash that wrote no JSON |
| Malformed JSON output | Parse error → `optimize()` falls back to greedy |

**Time budget.** `--time-limit` is the script's **total** budget, model build
included, and it is set strictly inside the watchdog: `OPTIMIZATION_TIMEOUT`
minus a margin of a tenth (at least 5 s) for the interpreter start, CP-SAT
stopping slightly late, and the result's serialisation and parse
(`solverTimeLimitSeconds`). **Upgrade note:** `OPTIMIZATION_TIMEOUT` is a plain
integer of milliseconds, and a value below 10 000 or a non-numeric one (such as
`5m`, which used to be read as 5 ms) now refuses to start; check deployments
that set it. It is refused at
startup: under about 6 s the solver's limit (never less than 1 s) would reach the
watchdog. The script measures, from process start — before the ortools import,
which alone takes a few hundred milliseconds — its start-up, input parse and
model build, and searches only for what is left (`solve_time_budget`); writing
the result after the search falls in the caller's margin. With less than
a second left it reports `UNKNOWN`, naming the build, rather than searching
past the deadline; the build itself checks the clock at every employee and stops
there too (#928). The search limit used to equal the watchdog, so a run that
searched to its limit was always killed first and degraded, discarding the
feasible solution it was about to return (#837). The build time is measured
rather than estimated by the caller because it depends on the instance
(employees × shifts, and how many pairings survive eligibility).

The model build precomputes each shift's bounds, date and duration once, and
expresses no-double-booking and minimum rest as one conflict relation: two
shifts conflict exactly when their intervals, each extended by the required
rest, meet. That relation is an interval graph, so one sweep finds its maximal
cliques and each becomes a single `AddAtMostOne` — equivalent to the pairwise
constraints, tighter for the solver, and computed once per rest value instead
of once per employee. The former pairwise builders recomputed both shifts'
bounds (with a date parse) on every comparison for every employee; measured in
the toolchain container, the build went from 21.2 s to 0.4 s at 40 employees
× 224 shifts and from 118 s to 1.5 s at 100 × 336.

Every constraint about a person is built from the shifts that person can take
(`_own_by_ord`), and shifts that require the same skills are tested against the
person once, so the build grows with the number of possible pairings instead of
employees × shifts (#928).

The SIGKILL escalation tests whether the process has **exited**
(`exitCode`/`signalCode`), not `ChildProcess.killed`: that flag turns true as
soon as a signal is delivered, so the escalation used to be dead code and a
solver ignoring SIGTERM ran on.

Only `OPTIMAL` and `FEASIBLE` count as an OR-Tools result. Every other solver
status arrives with no assignments, and passing it through used to hand the
planner an empty schedule reported as the optimum — on a published schedule, a
replan proposal with zero assignments (#811). The `optimize()` return status is
therefore `GREEDY_FALLBACK` whenever the solver produced no schedule, or a
time-limited one that covers less than the greedy schedule, whatever
the cause; `AutoScheduleService` turns that into a surfaced `engine: "greedy"`,
`degraded: true` result with the reason, rather than a silent substitution.

When **no** engine produces a schedule — the greedy fallback itself throws, so
`optimize()` returns `ERROR` with zero assignments, or the explicitly selected
greedy engine throws — the run fails with `OPTIMIZATION_FAILED` (500, a typed
`OptimizationFailedError` with a fixed message; the reason is logged) before
either persistence path: no replan proposal, no draft rows. That empty result
used to become a proposal breaking every commitment on a published schedule
and an `OK` run writing nothing on a draft (#858). Through the job queue the
failure surfaces as the job's `failedReason` and an `optimization.failed`
event.

Before solving, the script reads the objective's worst-case magnitude back from
the built model and refuses one at or above 2^62 with an `ERROR` result. The
objective stacks its priority levels as multiplied big-M scales, so that
worst-case magnitude grows with the product of every level's bound — staff
count, period length, shifts and hourly rates together — and a large enough
instance reaches it. The limit is conservative: an instance between 2^62 and
2^63 that CP-SAT might still accept degrades as well. Unguarded, CP-SAT would
return a bare `MODEL_INVALID`, or quietly switch to a floating-point objective
too coarse to keep the levels apart. Such an instance
currently always degrades to greedy; removing the limit means solving the levels
as lexicographic stages.

**CP-SAT formulation**:

- **Variables** — one boolean per `(employee, shift)` candidate assignment.
- **Hard constraints** — the full canonical set (see `constraintValidator.ts`): `max_staff` as a ceiling, no double-booking (absolute time), minimum rest, declared availability, required skills, daily-hours cap, rolling 7-day weekly-hours cap, average weekly hours, and maximum consecutive days — each also charging the employee's `existing_assignments` on other schedules. These match the greedy engine exactly (enforced by the parity suite); minimum rest and consecutive-days used to be soft objective penalties and are now hard.
- **`min_staff` is a target, not a hard constraint** — *overconstrained planning*. It used to be hard, which made the behaviour backwards: when the available staff could not cover even one shift, CP-SAT proved the whole model INFEASIBLE and the run degraded to greedy. The harder the problem, the worse the engine you got — and understaffing is the normal condition, not an exceptional one. A shortfall variable per shift is minimised instead, so `INFEASIBLE` now means what it should: a genuine conflict among rest, skill, availability or hours rules. The result reports `understaffedShifts` and `totalMissingStaff`, so a partial schedule is visibly partial.
- **Objective — four lexicographic levels, not a weighted sum.** MEDIUM > DISRUPTION > SOFT > COST. MEDIUM is coverage shortfall; SOFT is employee preferences, workload fairness, a surplus-staffing charge, rest blocks and weekend/night equity; COST is total labour cost. Priority expressed as a ratio between weights is not a guarantee: at the previous coverage-100 / preferences-55, two satisfied preferences outweighed one covered seat, and whether coverage dominated depended on how many preference terms a dataset happened to produce. CP-SAT optimises one scalar, so the ordering is emulated by scaling each level above a bound **summed from the coefficients that actually enter the model below it** — not derived from a weight, which is what made the first attempt wrong (preferences are ±10, not ±1, so soft outranked medium and the solver left shifts empty to satisfy an "avoid"). `optimizer.parity.test.ts` asserts the property directly.
- **Labour cost (soft, CP-SAT only) — a tie-breaker, never a reason to short coverage or unbalance the team.** `users.hourly_rate` exists and feeds the dashboard's monthly-cost figure, but the optimizer never saw it, so two schedules with identical coverage and fairness but very different total cost were indistinguishable to the solver. It doesn't fit the `constraintValidator.ts` checker shape: every other item there measures a *finished* solution, while cost is a preference the search should be steered by *while* solving — for CP-SAT that means a term in the objective function; the greedy engine has no objective to add a term to, so it is not steered by cost at all, the same asymmetry that already exists for workload fairness. It sits at the LOWEST lexicographic level, strictly below SOFT: always assigning the cheapest eligible person would defeat the equity goals SOFT already protects, so cost may only choose BETWEEN solutions already tied on coverage, commitments and fairness. Getting the scaling right needed care beyond the usual "bound the level above": every level ABOVE cost must exceed **both** the rescaled level below it **and** cost's own bound, since cost is summed into the objective independently rather than folded into another level's terms — missing the `+ cost_bound` term reintroduced the exact failure this mechanism exists to prevent, a real fixture leaving a shift unstaffed because covering it cost more than the solver's safety margin allowed. `hourly_rate` never reaches a log line, the solver's stdout, or any API response — it exists only inside the objective function.
- **Pairing: who may share a shift (hard).** `apart` — two people must not be on the same shift (conflict separation, or a control requirement). `requires` — one may only work a shift the other also works, for a trainee who must not work unsupervised. **`requires` is directional on purpose**: "they must work together" reads as symmetric and almost never is, since the supervisor works perfectly well alone, and a symmetric rule would forbid them from taking any shift the trainee is not on. Symmetric pairing is two rows. **Both can be hard only because coverage became a shortfall** — before that, "the trainee may only work with their supervisor" could make a period infeasible; now an unsatisfiable pairing leaves that person unassigned and the shift short, which is reported. Unlike skills and availability these cannot be folded into eligibility, because whether a pairing is legal depends on who *else* is assigned. The greedy enforces them but places a dependent only if the person they depend on is **already** on the shift: with no lookahead it may leave the shift short where CP-SAT would pair them — conservative, never illegal, and the same class of limitation as its inability to balance workload. Only generation and re-planning read these rules: an assignment made by hand and a shift swap are not checked against them. Rules are managed on the **Pairing rules** page, through `/employee-pairings` (list, create, edit the reason, delete), behind `employee.manage` — see the decisions table for why that permission and not `employee.read`.
- **"At least N people at level L" per shift (medium).** The rule regulated settings actually run on — one senior per night shift, one first-aider per site. **Not the same as the proficiency filter**: that says *everyone* assigned must be at least this good, while this is a **count** over the shift, and it cannot be expressed by narrowing eligibility since requiring everyone to be senior would make most rotas unstaffable. They are independent requirements over the same shift, hence separate columns. Modelled as a minimised **shortfall at MEDIUM**, beside coverage — made hard, a period with no available senior would produce no schedule at all, which is exactly the failure that made `min_staff` a target. A shift can be fully staffed and still have nobody qualified: a different problem with a different fix, so it is reported separately. An **unrecorded** proficiency does not count toward the requirement — the reverse of the eligibility filter, where unknown means "no reason to exclude"; here it would assert a competence nobody recorded, on the one rule that exists to guarantee it.
- **Skill proficiency is enforced, not just stored (hard).** `user_skills.proficiency_level` (1–5) has existed since the initial schema and is set per person on the Employees page, but the optimizer received skills as bare names — so someone at level 1 and someone at level 5 were interchangeable to it, and the data was captured, displayed, then discarded at exactly the point it would matter. `shift_skills.min_proficiency` now says what a shift needs, and both engines compare; a manual assignment applies the same test (`LACKS_REQUIRED_SKILL_SQL`). **Absent means unconstrained** on the shift and **unknown** on the employee, so a problem carrying no levels behaves exactly as before — without those defaults, adding the field would have silently re-qualified everyone. Note this expresses "*everyone* assigned must be at least this good", a predicate over each assignment; "*at least one* senior on this shift" is a counting constraint over the shift and a different mechanism, tracked separately.
- **A skill counts only while it is valid (hard).** `user_skills.valid_from` and `valid_until` are both included, and either can be empty for no limit. The day that counts is the one the shift starts on. `SKILL_VALID_SQL` (`services/requiredSkills.ts`) is the one definition: manual assignment, the list of available people, swaps, `skill_required` policies and the input of both engines read it.
- **Unsocial-hours equity (soft), one mechanism for two categories.** The hours fairness balances *how many* hours; these balance *which* hours. Weekend equity and night equity ask the same question of different shifts — who loses which days — so they are one contributor parameterised by a shift predicate rather than two copies. The unit is **days**, not hours: a four-hour Sunday shift costs the day either way, two matching shifts on one date cost one day, and work held on other schedules counts because the day is gone regardless of which schedule took it. Both definitions are configurable (`constraints.weekend_days`, `constraints.night_window`), since what counts as unsocial is sector-specific. Night is decided by **overlap** with the window, not by start time: 22:00–06:00 and 02:00–10:00 are both night work but only the first starts late — and the occurrence that catches the second is the window that began the *previous* day.
- **Minimum consecutive days off (soft).** `max_consecutive_days` caps how long someone works without a break and says nothing about the break: five-on, one-off, five-on, one-off satisfies it completely while the person never gets two days together — the difference between "not overworked" and "rested". A contract may ask for a run of N free days **at least once per rolling 7-day window**. That quantifier is deliberate: requiring *every* rest run to reach N would forbid a single day off outright, and requiring one per schedule *period* is meaningless over a month; one per rolling week is the formulation working-time regulations use. Soft rather than hard, because a hard rule makes an understaffed period unsolvable — the same reasoning that made coverage a target. The greedy engine does not optimise it (no global view, as with fairness), so `restShortfalls` in `constraintValidator.ts` measures both engines and neither is required to reach zero. `SoftRuleService` lists what it finds on the schedule, together with the days off, night turnaround and rotation checks below.
- **Minimum total days off per period (soft, reported).** Distinct from minimum consecutive days off above: that asks for one rest *block* per rolling week; this asks for a total *count* across the whole period, however distributed — a contract can guarantee a weekend every week while staying silent on whether four weeks of exactly one rest day each add up to enough time off overall. The contract stores a **rate** per 7-day reference period (`employment_contracts.min_days_off_per_period`), not an absolute count, because a contract has no fixed schedule length to be absolute about; `daysOffShortfalls` in `constraintValidator.ts` prorates it against the days of the schedule the contract covers (`ceil(rate × periodDays / 7)`). Both rules measure over the schedule's own dates (`OptimizationProblem.period`), not from its first shift to its last: a ward closed at the weekend gives its people the weekend off, unless they work on another schedule then (#1266). Soft for the same reason as every other item in this family: a hard rule makes an understaffed period unsolvable.
- **Night-then-morning turnaround (soft, reported).** The general minimum-rest hard constraint is calibrated for an ordinary turnaround, not the fatigue a night shift leaves behind — a gap that clears the general figure can still be a recognised unsafe pattern: finish a night shift, come back a few hours later for an early morning one. `illegalTurnarounds` in `constraintValidator.ts` checks the same pair of adjacent shifts `min-rest` already looks at, against a separate, normally higher, threshold (`constraints.min_hours_after_night_shift`, default 11h) that only applies when the earlier shift was night work. Only the IMMEDIATELY next shift is examined — the pattern this exists to catch is about adjacency, not general workload. Soft for the same reason as every other item in this family: made hard, an already-tight rota with one person able to cover the gap becomes unsolvable. Rotating shift TYPES across periods so nobody holds nights indefinitely is a related but separate concern, tracked separately since it needs carried history across periods rather than a same-period check.
- **Shift-category rotation across periods (soft), on the same weekend/night categories equity already tracks.** Equity above minimises the *total* spread of category days across employees over the history horizon — it can be perfectly balanced in total while one person still works nights three straight periods running and another has the inverse pattern, since a spread has no notion of adjacency between periods. This charges *consecutive-period concentration* on the same person, independent of the running total: `AutoScheduleService` walks the same predecessor chain `resolvePredecessorId` uses, one period at a time up to a bounded lookback (6 periods), and counts how many of the most recent consecutive **published** periods had the employee working at least one day of the category — stored as `Employee.consecutive_category_periods`, a count of *periods*, not days, which is why it is a field of its own rather than a reuse of `carried_load`. `shiftRotationViolations` in `constraintValidator.ts` flags an employee assigned to a category this period whose streak already meets or exceeds `constraints.max_consecutive_category_periods` (default 2). Soft for the same reason as every other item in this family: made hard, an organization with too few night- or weekend-qualified staff to always rotate becomes unsolvable. Only the CP-SAT engine is steered by it (`_rotation_terms` in `schedule_optimizer.py`, at the same SOFT level as the equity terms it is layered on top of) — the greedy engine has no global view to balance with, the same asymmetry that already applies to weekend/night equity itself.
- **Workload fairness (soft).** Minimises the spread between the busiest and least-busy employee, measured in minutes so half-hour shifts are not invisible. Squared deviation from the mean is the textbook form and is what Timefold uses, but CP-SAT is a linear/integer solver, so it would need a piecewise-linear approximation whose parameters are harder to justify than the thing they approximate; the spread is exactly expressible in two auxiliary variables. Its known weakness — indifference to the middle of the distribution — is stated rather than left to be discovered. An employee eligible for no shift at all is left out of the balance rather than counted at zero, which would pin the minimum and make the spread a constant; that exclusion used to drop the term for everyone instead. The greedy engine cannot balance at all (no global view), which is why the engine is always reported.
- **Surplus staffing is charged (soft), at a derived weight.** Fairness rewards over-staffing *indirectly*, because adding people flattens the distribution: when the term first landed, a 3-shift / 4-employee fixture went from 6 assignments to 8, buying an even split with two extra shifts of wages. One extra assignment can improve the spread by at most the longest shift's duration, so surplus is charged strictly more than that — over-staffing is never worth a fairness gain, while remaining available when coverage needs it, since shortfall sits at MEDIUM and outranks both.
- **A published assignment is a commitment, not a proposal.** `generate` used to solve from scratch every time, so re-running it on a published schedule could legally reshuffle everyone — wrong in a way no scheduling metric can see, since a published assignment is something a person has arranged their life around. **Publishing is what writes the pin**, in the same transaction as the status change — "published" and "committed" are one fact, and a crash between them would leave a live schedule the optimizer is free to reshuffle. Only `pending` and `confirmed` assignments are pinned: nobody is relying on work they declined. An assignment added to an *already published* schedule is pinned on creation, with the schedule's status read inside the `INSERT` rather than fetched first, so a schedule published between the read and the write cannot produce an unpinned commitment. Assignments on a published schedule carry `is_pinned`, enter the model as commitments, and are rewarded at **their own objective level between coverage and the soft terms**: above preferences and fairness, so a commitment is never broken to satisfy a preference however many accumulate; below coverage, so it *is* broken rather than leave a shift unstaffed. Pinning is a stored column, not inferred from schedule status, because a planner deliberately unpinning one person is the normal way to use this and an inferred rule leaves nowhere to record it. **The diff is the deliverable**: every run reports `keptCommitments` and `brokenCommitments`, and a broken one is logged with the affected users named — reporting both halves matters because an empty broken list on its own is indistinguishable from a diff that was never computed. Re-solving with unchanged inputs returns zero changes, which the previous implementation could not do at all.
- **Re-solving a published schedule PROPOSES; approving is what applies it.** `generate` used to write its result and report the diff afterwards, so a planner learned that fourteen people had moved by reading the response — the change to their commitments had already happened before anyone could judge whether it was worth making. On a published schedule the run now writes nothing: it records the whole solved plan in `schedule_replan_proposals` and returns `status: 'PROPOSED'` with a `proposalId`, and `POST /schedules/:id/replan-proposals/:proposalId/apply` (or `/reject`) decides it. The Schedule page opens the pending plan after such a run, and from *Review re-plan* on a published schedule: it lists by name and shift who the plan adds, removes and keeps compared with the assignments of now (`GET /schedules/:id/replan-proposals` carries the names of the people in each plan), and applies or rejects it. Drafts keep the immediate path — nobody has been told anything about a draft. **Applying is what makes the diff true**: the old persist path was `INSERT IGNORE` and nothing else, so assignments the optimizer dropped survived the run and `brokenCommitments` named people who were still assigned in every read path the app has; a schedule solved twice was the union of both solves. Applying removes what the approved plan leaves out and writes what it adds, pinned, in one transaction. **Staleness is handled by verify-at-apply**: the stored plan is checked against live data, with its shifts and people locked (the shifts still exist and still belong to this schedule, the people are still active, and everyone still fits: not booked elsewhere, absent, short of a skill or past a limit) and refused *whole* if anything moved, because a plan that is 95% still valid is not 95% approved. Re-solving at approval time was rejected — a solver is not required to return the same optimum twice, so an approved diff could legitimately fail to reproduce and the planner would have approved a decision the system then declines to make. A second re-solve **supersedes** any undecided proposal rather than leaving two. Deciding is gated on `schedule.publish`, deliberately stronger than `schedule.optimize`: applying a plan changes commitments people were already told about, and gating it on the weaker permission would let anyone who can press "generate" rearrange a live schedule. **Everyone whose commitment the applied plan breaks is notified inside the same transaction** — the removal and the message commit together, so nobody is left unassigned and uninformed, which is what the outbox exists to rule out. One message per person listing every shift they lost, not one per shift: a re-solve that moves forty people can take several from the same one, and forty separate emails bury the fact that their week changed. Only *pinned* losses are announced — an unpinned assignment on a published schedule is one nobody was told about, and announcing it would claim a shift was taken away that the person never knew they had. One audit row per broken commitment, attributed to the **approver**: the optimizer produced the plan but a person decided to apply it, and recording a machine actor would now be the synthetic attribution.
- **`INFEASIBLE` now has exactly one cause, and it is explained.** Measured rather than assumed: with coverage a minimised shortfall, assigning nothing satisfies every remaining hard rule, and skills and availability produce no constraints at all (an ineligible pairing is never given a variable). The only thing left that can make a problem unsolvable is an employee's `existing_assignments` — work on OTHER schedules, fixed facts here — already breaching a daily, weekly or consecutive-day limit. `findOverCommitments` in `constraintValidator.ts` detects that deterministically before solving, names the employee, the rule and the numbers, and the engine EXCLUDES them rather than failing the run: they cannot legally take more work anyway, so removing them changes no legal outcome and everyone else still gets a schedule. Reported on every run through `overCommittedEmployees`, not only on failures. An unsat core was considered and rejected — assumption literals would disable parts of CP-SAT's presolve on every solve to explain a case decidable in one pass over data already in hand.
- **Nothing rewards staffing between `min_staff` and `max_staff`.** The objective used to add a flat reward per assignment, so with coverage hard-bounded the solver always filled to `max_staff`: more people was always worth more and nothing charged for them. `min_staff` therefore never acted as a target, and the greedy engine — which fills only to `min_staff` — produced systematically different staffing from the same input, invisibly, since the parity suite checks constraint validity and not staffing level.
- **stdout contract** — a single pure-JSON document; CP-SAT search logging is disabled (`log_search_progress = False`) so diagnostics never interleave with the result. Diagnostic prints go to stderr.

**Performance characteristics**: CP-SAT is branch-and-bound with propagation. Small problems (< 50 shifts, < 30 employees) typically solve in under 1 s. Large problems run until `timeLimitSeconds` (default 300 s for the Python call) then return the best feasible solution found.

---

## 7. Module system

The core has no switches. Each optional feature is a row in the `modules` table, off on a new installation and turned on in Settings → Modules, for everyone. The demo seed turns every module on.

| Module code | What it guards |
|---|---|
| `on_call` | `/on-call` |
| `loans` | `/org/loans` |
| `policy_exceptions` | `/policies/exceptions` |
| `kiosk` | `/departments/:id/kiosks`, `/departments/:id/geofences`, `/attendance/kiosk/punch` |
| `budgets` | `/cost-plans`, `/attendance/cost-estimate`, `/shifts/staffing-suggestion` |
| `governance` | `/responsibility-rules`, `/org/authority`, `/org/history`, `/roles/:id/timeline`, `/roles/users/:userId/timeline` |
| `sso` | `/sso/providers`, `/auth/sso` |
| `integrations` | `/webhooks`, `/notifications/push/device-token` |

A disabled module's routes return **404** (not 401) so consumers cannot infer the route's existence. `requireModule(code)` guards every route of a module. It runs after `authenticate`, except on the routes that have no user: the kiosk punch and the SSO login.

Core requests skip the data of a module that is off (`moduleEnabledSql`): a clock-in ignores geofences, and no webhook delivery or native push is queued. Jobs already in a queue are still delivered.

`authorizationMatrix.ts` names the module of each operation. Its suite fails when a route's guard differs from the table, when a seeded module guards nothing, or when an operation answers anything but 404 while its module is off.

The interface asks `GET /modules/enabled`, open to every signed-in user, which modules are on. The menu, the tabs and the panels of a module that is off are hidden and make no request, and the address of such a page redirects to the dashboard like an unknown one. A page belongs to a module through `module` in `frontend/src/routes.ts`; inside a page use `useEnabledModules()`.

Admin API: `GET /modules`, `PUT /modules/:code` (requires `settings.manage`).

The module-state cache is shared across replicas: a change publishes an invalidation over Redis and a 30-second TTL bounds staleness if the message is missed (`services/moduleCache.ts`).

---

## 7a. Attendance tracking

Clock-in/clock-out punches, independent of shift assignment (an employee may punch without one, e.g. for unscheduled work), with a separate approval step before the hours count toward reporting.

```text
POST /attendance/clock-in            clock in (self)
POST /attendance/:id/clock-out       clock out an open record (self, ownership-checked)
GET  /attendance                     list (own for employees, all for holders of attendance.approve); optional startDate, endDate, and open=true for a record without a clock-out
POST /attendance                     add the record of a person who forgot to punch, requires attendance.approve
GET  /attendance/:id                 read one (own or approver)
POST /attendance/:id/approve         requires attendance.approve
POST /attendance/:id/reject          requires attendance.approve
POST /attendance/:id/correct         requires attendance.approve
GET  /attendance/cost-estimate       planned vs. actual hours/cost for a date range — requires the budgets module and attendance.read
GET  /attendance/timesheet           hours per person of an org unit, requires attendance.read
GET  /attendance/periods             closed periods, requires attendance.read
POST /attendance/periods             close a period, requires attendance.approve
DELETE /attendance/periods/:id       reopen a period, requires attendance.approve
GET  /attendance/periods/:id/export  hours of a closed period as CSV or XLSX, requires attendance.read
```

**Lifecycle**: `clock-in` creates a record with `clock_out = NULL, status = 'pending'`. `clock-out` fills `clock_out`. Only a clocked-out record (`clock_out IS NOT NULL`) can be approved; a still-open record can only be rejected outright.

**One open record per user (#851)**: the schema enforces it, not only the service. `attendance_records.open_marker` is a stored generated column, `1` while `clock_out IS NULL` and `NULL` once closed, under `UNIQUE (user_id, open_marker)` — MySQL has no partial unique index, and a unique key admits any number of NULLs, so closed records are unrestricted. The service still checks for an open record first, for the common case; two concurrent clock-ins that both pass that check are settled by the key, and the losing INSERT's `ER_DUP_ENTRY` is mapped to the same `409 CONFLICT`. Before the key existed, a double tap could create two open records whose hours were later paid twice. The migration that added the key (`20261108120000_harden_attendance_punches`) first closed any duplicates already present: per user the newest open record stays open and each older one is closed at its own `clock_in` (zero hours), keeping its status and gaining a note that says so.

**Punch source**: each record stores `source` (`self`, `kiosk`, or `manual` for one a reviewer added) and, for a kiosk punch, `kiosk_device_id` — where the record was opened. The `attendance.clock_in` and `attendance.clock_out` audit entries carry the same pair in their `after` payload, since a record opened at a kiosk can be closed elsewhere.

**Separation of duties**: a reviewer holding `attendance.approve` still cannot approve, reject, correct or add their own record. `AttendanceService.approve`/`reject` guard on `user_id != reviewerId` in the same atomic `UPDATE ... WHERE status = 'pending'` used elsewhere in the codebase, returning a clear "cannot approve your own attendance record" error rather than a generic conflict.

**Corrections**: a reviewer changes the times of a wrong or unfinished punch with `POST /attendance/:id/correct`, which takes `clockIn`, `clockOut` (ISO 8601 with an offset) and a required `reason`. The record is `pending` afterwards, whatever its status was, so corrected hours count only once they are approved. A record moved to another day is linked to the only shift of the person on that day, or to none; within its day it keeps its shift. The clock-out cannot be in the future, and the times cannot overlap another record of the same person that is not rejected (`409`). The person and their records are locked during the check, so two corrections at the same time cannot overlap either. The `attendance.correct` audit entry holds the old and the new times and shift, the reviewer and the reason, and is written in the same transaction: a correction never exists without it.

**Adding a missing record (#1191)**: `POST /attendance` takes the `userId` of a person in the reviewer's scope with the same `clockIn`, `clockOut` and `reason` as a correction, and follows the same rules: no clock-out in the future (`400`), no overlapping times and no day of a closed period (`409`), never the reviewer's own record (`403`). The record is linked to the person's shift of that day when there is exactly one, and is `pending`, so its hours count only once approved. The `attendance.add` audit entry says who added it and why.

**Timesheets and closed periods (#1030)**: `GET /attendance/timesheet` gives the hours per person of an org unit between two days, from approved records only. Total hours are ordinary plus overtime, where overtime is what exceeds the weekly hours of the person's contract (40 without one) from Monday to Sunday; a week that starts before the range counts its earlier days towards the limit. Night hours (22:00 to 06:00) and Sunday hours are parts of the total and can overlap. A record belongs to the day it starts, also when it ends after midnight. Durations are elapsed time, so a night with a clock change counts the hours worked; days, nights and Sundays follow the time zone of the backend process. There is no category for public holidays.

Closing (`POST /attendance/periods`) stores those hours per person in `attendance_period_lines`. It is refused before the period has ended, while a record in it is pending or open, and when it overlaps another closed period of the unit. A record in a closed period cannot be corrected, and a correction cannot move a record into one (`409`). Closing, correcting and adding lock the same people and their attendance records before they read anything else, so of two at the same time the second sees the result of the first. A person who belongs to two units is counted in the one that closes first. Reopening (`DELETE`) removes the stored hours and keeps them in the `attendance.period_reopen` audit entry. It is refused (`409`) when a retention period (§10) has deleted records of the period, because closing it again would lose their hours. An org unit with closed periods cannot be deleted.

**Cost estimate**: compares planned cost (sum of `shift_assignments` hours × `users.hourly_rate` for the date range) against actual cost (sum of approved `attendance_records` hours × hourly rate) per department. Gated by the `budgets` module and by `attendance.read`.

Required permissions: `attendance.approve` (approve/reject/correct/add, close and reopen periods), `attendance.read` (view others' records, timesheets and cost estimates). Clock-in/out require no special permission beyond authentication — every user can punch for themselves.

**Geofencing (#308)**: `clock-in` optionally carries `latitude`/`longitude`. Enforcement is per-caller and opt-in per department — `GeofenceService.isCallerWithinAllowedGeofence` resolves the departments the caller belongs to; if none of them has an active `department_geofences` row, geofencing has no effect. Once at least one of the caller's departments has an active fence, the punch is rejected (a `ValidationError`, and an `attendance.clock_in_rejected_geofence` audit entry against the `user` entity, since a rejected punch creates no record) unless the point falls inside at least one of them — a caller in several departments is satisfied by any one fence, so a multi-site employee isn't blocked by a department they aren't physically at. The coordinates are used for that check only and never stored (#1051): an accepted punch keeps the id of the fence that contained it (`attendance_records.geofence_id`, `NULL` when no fence was checked), and a rejected one keeps only the audit entry. Fences are polygons (`{lat, lng}[]`, at least 3 points), checked with a plain ray-casting point-in-polygon test (`backend/src/utils/geo.ts`) rather than a spatial database feature or a mapping library — deliberately, per this project's usual preference for owned code over a new dependency where the algorithm is small.

```text
GET    /departments/:id/geofences               list a department's fences
POST   /departments/:id/geofences                create a fence
PUT    /departments/:id/geofences/:geofenceId    update a fence
DELETE /departments/:id/geofences/:geofenceId    delete a fence
```

Same access rule as every other department sub-resource: `settings.manage` reaches any department, `department.manage` only the caller's own. Configured from Settings → Geofences (admin only); the editor is a plain coordinate-list form, not a map — see that component's header for why.

**Kiosk clock-in (#309)**: a shared tablet parked at a physical location, punching by employee id rather than a user login — there is deliberately no signed-in user at a kiosk. Authentication is a per-device token (`X-Kiosk-Token` header), not a JWT: `KioskService.authenticate` hashes the header with SHA-256 and looks up `kiosk_devices` by the hash, the same token-hashing pattern `RefreshTokenService` uses for refresh tokens. The raw token exists in plaintext only once, in the create response — only its hash is ever stored, so it cannot be shown again if lost; the admin UI displays it once and the device operator must copy it into the tablet immediately.

```text
GET    /departments/:id/kiosks              list a department's kiosk devices
POST   /departments/:id/kiosks               register a device, returns its one-time raw token
DELETE /departments/:id/kiosks/:kioskId      revoke a device
POST   /attendance/kiosk/punch                punch (toggle) by employee id — kiosk-token auth, no user session
```

`POST /kiosk/punch` is mounted ahead of `authenticate` in `routes/attendance.ts` so it never runs through user auth: `authenticateKiosk` (`middleware/kioskAuth.ts`) is the only gate. It resolves the employee id to a user scoped to the device's own department (`KioskService.resolveEmployee`, an active `users` row joined to `user_departments`), then calls `AttendanceService.punch(userId, deviceId)`, which toggles — clocks in if the user has no open record, clocks out the open one otherwise — so the same button on the tablet serves both directions without the employee having to remember their current state. A punch arriving less than 10 seconds after that user's previous one is treated as a double tap (or a client retry): nothing is recorded and the earlier punch is returned, so a double tap at the end of a shift does not clock the person back in. Of two simultaneous taps the second gets a `409`. Kiosk punches are **exempt from the geofence**: the device is bound to one department and physically placed there, and it sends no coordinates, so checking the fence rejected every kiosk clock-in in a fenced department. Self punches are always checked. Each kiosk punch records `source = 'kiosk'` and the device id on the record and in its audit entry.

Managing devices and geofences follows the rule for editing the department itself (§5). Configured from Settings → Kiosk Devices (admin only). The public punch page lives at `/kiosk` (that settings tab shows the full address to open on the tablet) — outside the authenticated app shell, since a device browser has no user session — and stores its device token in `localStorage`, scoped to that browser/tablet rather than to any person. The CORS policy allows the `X-Kiosk-Token` header, so the page also works when the API is on another origin.

---

## 7b. Business policies

**Module boundary (canonical reference — five modules share adjacent "is this allowed" responsibility; this is where each one's job starts and stops):**

| Module | Scope of ONE call | Called from | NOT its job |
|---|---|---|---|
| `PolicyService` | CRUD + scoped lookup on the `policies` table itself. No enforcement logic — it stores and retrieves rows, and `listApplicable`/`getGlobalValues` answer "which rows apply here", never "is this legal". | `routes/policies.ts`, `PolicyValidator`, `ComplianceEngine`, `CompliancePresetService` | Deciding whether a policy is breached — that is every caller's own job once it has the rows. |
| `PolicyValidator` | One candidate `(user, shift)` pair against every applicable **non-hours** policy (`manual_assignment_locked`, `skill_required`). Reports blocking violations plus whether an approved `PolicyExceptionRequest` already covers each one. | `routes/policies.ts` (`POST /validate/assignment`), `AssignmentService.createAssignment` | Rest-hours/weekly-hours/consecutive-days policies — explicitly routed to `ComplianceEngine` instead (see its own resolution chain below); whole-schedule legality — that's `constraintValidator`'s scope, not a single candidate's. |
| `ComplianceEngine` | One candidate shift against one user's **existing** assignments, for the four working-time rules (`min_rest_hours`, `max_hours_week`, `max_average_hours_week`, `max_consecutive_days`) and the daily hours of the contract. Resolves the applicable thresholds through `WorkingTimeLimitsService` — a GLOBAL `policies` row is a ceiling the contract and `user_preferences` may only tighten; legacy `system_settings` and the default fill in only where no policy exists — the same resolver the optimizer's problem is built from (#883). Pure rule functions (`checkCompliance`) are DB-free and unit-tested standalone; the reads around them are `findUnplaceable`'s. | `services/placement.ts`, for manual bookings, generated schedules, replan proposals, swaps and shift edits | Anything not in the rules above; whole-schedule legality (see `constraintValidator` below) — this only ever sees one user's own shifts, never staffing caps, skills, or another employee's schedule. |
| `WorkingTimeLimitsService` | Resolves weekly hours, consecutive days and minimum rest for a set of users over a period, in four queries for any number of users. A GLOBAL `policies` value is a ceiling the contract and `user_preferences` may only tighten; without one, contract → `user_preferences` → `system_settings` → default; a contract covering only part of the period is combined with what applies without it (tightest). Returns the contracts it read, so a caller needing their other limits does not read them twice. | `services/placement.ts` (the people a change places, per day), `AutoScheduleInputLoader` (the candidate pool, the schedule's period) | Enforcing anything — it answers "what is this person's limit", and the callers decide what breaks it. |
| `CompliancePresetService` | Applies a **named bundle** of `min_rest_hours`/`max_average_hours_week`/`max_consecutive_days`/`required_break`/`max_average_hours_night` policy rows in one call (e.g. `eu_basic_limits`), upserting by key. Pure convenience over `PolicyService.create` — it contains no rule logic of its own. | `routes/policies.ts` (`POST /presets/:code/apply`) | Enforcement — applying a preset only creates ordinary `policies` rows; `ComplianceEngine` is what makes them count. |
| `constraintValidator` (facade over `optimization/constraints/*`) | A **whole solved schedule** — every employee, every shift, symmetric all-pairs checks (staff caps, double-booking, skills, unavailability, and its own copies of min-rest/max-consecutive-days/max-weekly-hours scoped to the OPTIMIZATION PROBLEM, not the `policies` table). The one authority both scheduling engines (CP-SAT and greedy) are measured against; drift between them is a red test (`optimizer.parity.test.ts`). | `ScheduleOptimizerORTools`, the greedy engine, `optimizer.parity.test.ts` | Reading the `policies` table at all — a solved schedule's legality is judged against the `OptimizationProblem`'s own per-employee contract fields (`max_hours_per_week`, `max_consecutive_days`, …), resolved into that shape once at problem-build time, not against `policies` rows directly. |

**Why `ComplianceEngine` and `constraintValidator` both have a min-rest/max-consecutive-days/max-weekly-hours check, and this is not the duplication it looks like.** They judge different things at different scopes: `ComplianceEngine` is an asymmetric, backward-looking check — one NEW candidate shift against a user's shifts that already exist, called synchronously outside any solve (a manual assignment, a shift swap); `constraintValidator` is a symmetric, whole-schedule check — every pairing among every shift ANY employee holds in one proposed solution, called only from inside the two scheduling engines and their parity suite. Forcing one shape onto the other would not simplify either: `ComplianceEngine` has no "whole schedule" to iterate, and `constraintValidator` has no "candidate vs. existing" asymmetry to preserve. What WAS genuine, accidental duplication — the overnight-aware shift-bounds/duration arithmetic each had reimplemented privately, the exact defect class `optimization/shiftTime.ts`'s own header warns about — is fixed: `ComplianceEngine` now imports `shiftBoundsMs`/`shiftMinutes`/`exceedsHours` from that module instead of keeping a fourth private copy of overnight-shift math.

A policy that nothing would enforce answers `400`, on creation and on update: an unknown key, a value the policy cannot use, a working-time key outside the `global` scope, or a unit, schedule or template scope without its `scopeId`. The rule is `createPolicyBody` in `packages/shared`, with one value schema per key in `policyValues`; the form validates with it and shows a field for the value of the chosen key, and `WorkingTimeLimitsService` and `PolicyValidator` read the stored value through the same schemas. An update is checked as the whole policy it would leave. A row saved before this check with a key or a value no rule can use was switched off by the migration `20261224030000`; it can be deleted, not reactivated. Two such shapes did have an effect before that upgrade and lose it: a number above the range (a rest of 200 hours) and a skill list mixing numbers and text. An administrator who finds one of those policies switched off creates it again with a valid value. When several active global policies set the same limit, the strictest holds.

| `policyKey` | Enforcement |
|---|---|
| `manual_assignment_locked` | **Enforced.** Blocks `POST /assignments` outright unless the person has an approved `PolicyExceptionRequest` for that shift. |
| `min_rest_hours`, `max_hours_week`, `max_consecutive_days` | **Enforced, `global` scope only.** `policy_value: { hours: number }` (above 0, at most 168), and `{ days: number }` for the last one (1 to 31). A policy row for one of these keys now participates directly in the resolution chain of `WorkingTimeLimitsService` — see the rule-set section below. |
| `max_average_hours_week` | **Enforced, `global` scope only.** `policy_value: { hours: number, weeks: number }`, up to 52 weeks. In any run of that many consecutive weeks a person works no more than `hours` a week on average. It stands next to `max_hours_week`, which caps every single week. See "Average weekly hours" below. |
| `max_average_hours_night` | **Enforced, `global` scope only.** `policy_value: { hours: number, weeks: number }`, hours a day. The same average for people whose contract says they normally work at night. See "Night workers" below. |
| `required_break` | **Enforced, `global` scope only.** `policy_value: { hours: number, minutes: number }`. A shift longer than `hours`, break included, needs an unpaid break of at least `minutes`. See "Breaks" below. |
| `skill_required` | **Enforced.** `policy_value: { skillIds: number[] }`, at least one skill. `PolicyValidator.evaluate()` checks the candidate user's `user_skills` valid on the shift's day against the list, for `POST /validate/assignment`. Everything that puts a person on a shift applies it with the same scopes and approved exceptions through `LACKS_POLICY_SKILL_SQL` (`services/requiredSkills.ts`): `findUnplaceable`, both scheduling engines, and the lists of people and swaps on offer. A manual assignment answers `409 POLICY_SKILL_REQUIRED`. |
| `staffing_min` | **Refused**, like any unknown key. It has no per-assignment meaning — adding one person to a shift can only move it toward a minimum, never away — and the actual minimum-staffing check already exists per-shift as `shifts.min_staff` / `shift_templates.min_staff`, enforced by both scheduling engines' `coverageShortfalls`. |

**An exception is for one person.** `POST /policies/exceptions` takes a `policyId`, the `shiftId` (one the caller can see) and the `userId` it is for: the caller, or anyone in a unit where they hold `assignment.manage`. `PolicyValidator` matches the policy, the shift and that person, so a colleague on the same shift is still held to the rule. A request that would change nothing answers `409`: the working-time limits have no exceptions, the policy must be stopping that person on that shift, and no request for the same three may be waiting for a decision. Exceptions approved before the person was stored name nobody and waive nothing.

**Configurable compliance rule sets, seeded from a jurisdiction preset.** The resolution of a person's working-time limits used to stop at the user's employment contract, `user_preferences`, and the legacy `system_settings` keys — never the `policies` table, even though `PolicyValidator` had documented since its own introduction that "the heavy lifting... is performed by the existing ComplianceEngine." An organization's own rule set genuinely participates now: a GLOBAL, active `policies` row for `min_rest_hours` / `max_hours_week` / `max_consecutive_days` is a ceiling: a personal contract or preference may tighten it but never loosen it (every `user_preferences` row carries 40h / 5 days by default, so letting the preference win had made the policy reach almost nobody), and it beats the old system-wide fallback. **Not a hardcoded jurisdiction implementation**: the rule is an ordinary row created through the existing `POST/PUT/DELETE /policies` CRUD, editable or removable individually like any other policy. `CompliancePresetService` (`GET /policies/presets`, `policy.read`; `POST /policies/presets/:code/apply`, `policy.manage`) is a convenience for loading a **named bundle** of these rows in one call rather than typing three by hand — the only preset is `eu_basic_limits` (11h daily rest, 48h a week on average over any 17 weeks, 6 consecutive working days, a break of 10 minutes in shifts longer than 6h, which national law may require to be longer, 8h a day on average in any week for night workers; it does not cover all of Directive 2003/88/EC). It sets no weekly maximum: that comes from the contract, the preferences or the system setting, and a `max_hours_week` policy created before stays until someone deletes it. It is applied by upserting on the key, so re-applying never duplicates a row and a rule under a different key the organization already customized is left untouched. A preset is data, not enforcement code: each is an entry in `COMPLIANCE_PRESETS` over the policy keys above. There is no FLSA or Fair Workweek preset.

**Breaks.** `shifts.break_minutes` and `shift_templates.break_minutes` hold the unpaid break inside a shift. It does not move the start or the end, so overlaps and rest are unchanged, but it is not work: `shiftMinutes` in `optimization/shiftTime.ts`, its copy in the solver and `SHIFT_HOURS_SQL` take it out, and with it every limit, report and planned cost. Clocked hours stay as punched, since a person clocks out for the break. `assertBreaks` (`services/shiftBreaks.ts`) applies the `required_break` policy and refuses a break as long as the shift. It runs when a shift or a template is created, when an edit changes the day, the times or the break of a shift, when a template is edited, and when a schedule is filled from a template, duplicated or imported. Shifts saved before the policy stay as they are.

**Night workers.** `nightWork` on an employment contract says that the people on it normally work at night. `max_average_hours_night` applies to them alone and to all their hours, by day too. `WorkingTimeLimitsService` turns it into one more limit on average weekly hours: the hours a day times six, because the directive leaves the weekly day of rest out of the average. Everything below holds for it as well. The contract states it because the shifts cannot: a schedule being made would decide the limit it is judged by. In a schedule that a night contract covers only in part, the limit holds for all of it.

**Average weekly hours.** `optimization/averageHours.ts` defines the rule for the validator, the greedy engine and `ComplianceEngine`; CP-SAT states it again and the parity suite compares them. The window moves one day at a time, because with fixed calendar periods someone could work long weeks on both sides of a boundary. Every day of approved leave counts as a seventh of the weekly limit, which has the effect the directive asks for: leave makes no room for longer weeks. Leave of some hours and declared unavailability do not count. The check needs the work and the leave of the whole window before and after a shift, so `findUnplaceable` and `AutoScheduleInputLoader` read that far when a policy sets the limit, and 14 days otherwise. Work done before the installation is not known and counts as zero. When past work alone is over the average, a person gets no shift on the days that share a window with it. `GET /preferences/me/limits` returns the limits as `averageHours` and the profile shows them.

**Every assignment or swap refused for compliance is persisted**, one row per rule broken (not per check — a single candidate can fail more than one rule at once) in `compliance_violations`. The engine itself only reads; `createAssignment` and the swap approval record the refusal (`recordComplianceViolations`) after their transaction has rolled back, because the foreign key makes the insert lock the person's `users` row, which the refused transaction may still hold. The record exists because a rejected attempt previously left no trace anywhere: the caller saw an error and nothing was written, so a "compliance violations trend" had no data to be a trend of. `GET /reports/compliance-violations-trend` (`report.read`, same gate as the rest of the reports router) aggregates the count per day and rule code over a range — day-and-code granularity rather than a single running total, since a planner needs to see *which* rule is recurring and *when*. No frontend view consumes it.

**System settings.** `services/settingsRegistry.ts` declares every setting with its type, default and reader; a migration seeds it, and `api.integration.test.ts` fails when the table and the registry differ. `PUT /settings/:category/:key` refuses a value outside the type.

| Setting | Default | Effect |
|---|---|---|
| `general.currency` | `EUR` | Currency of every amount in the app, any ISO 4217 code. Amounts already entered are not converted. |
| `scheduling.max_hours_per_week` | 40 | Working-time fallbacks for a person whose contract, preferences and policies state no value (see §6). |
| `scheduling.max_consecutive_days` | 5 | |
| `scheduling.min_hours_between_shifts` | 8 | |
| `attendance.late_clock_in_grace_minutes` | 10 | Minutes before a late clock-in is reported as an anomaly. |
| `attendance.early_clock_out_grace_minutes` | 10 | The same for an early or missing clock-out. |

`GET /preferences/me/limits` answers the working-time limits that apply to the caller today, with the daily hours cap only when the contract in force sets one; Settings → Work Preferences shows them.

**Shift preferences.** On the same page every signed-in person marks a weekday and a time of day as preferred or avoided (`GET` and `PUT /preferences/me/shifts`, table `user_shift_preferences`; the `PUT` replaces the whole list). The weekday is the one the shift starts on. A morning shift starts from 04:00 to 11:59, an afternoon shift from 12:00 to 17:59 and a night shift from 18:00 to 03:59, so a 12-hour shift from 19:00 is a night. A shift template was not used, because it belongs to one department and people work in more than one. Both engines read the preferences as a wish: they decide between people who can equally take a shift, and never against a hard rule or the staff a shift needs. In CP-SAT they share the SOFT level with workload fairness, which usually weighs more. The columns `preferred_shifts` and `avoid_shifts` of `user_preferences` held template ids, and nothing reads them any more.

**Attendance anomalies, by contrast, are computed at query time rather than persisted** — `AttendanceService.detectAnomalies` (behind `GET /reports/attendance-anomalies`, same gate) — because nothing about a punch is at risk of being lost the way an unrecorded compliance violation was: `attendance_records` and `shifts` already hold everything an anomaly is derived from, so a second table would only cache a query rather than record a fact that would otherwise vanish. All four patterns are flagged in one pass — late clock-in, a clock-out left open well past the shift's end, an early clock-out, and a punch with no matching assignment at all — each result referencing the underlying `attendance_records` row (not just a computed dashboard figure), so a later reconciliation-or-payroll-authorization step can act on the exact punch. The Reports page lists them, with the skill gap of a chosen department next to them. The two threshold-based patterns (late/early) read their grace period from `system_settings` (category `attendance`), organization-configurable rather than a hardcoded cutoff, consistent with how this system treats other thresholds elsewhere. The arithmetic runs as `TIMESTAMPDIFF` in SQL rather than parsing a MySQL `DATETIME` string back into a JavaScript `Date` and guessing its timezone — the same reasoning `SHIFT_HOURS_SQL`/`shiftAbsEnd` exist for elsewhere in this codebase.

---

## 7c. Notifications

In-app notifications (`notifications` table) are the base layer — `NotificationService.notify()` writes one on any event a service decides is worth surfacing. Two delivery channels are transactional-outbox extensions on top of that same write, both optional and both gated on their own configuration so a deployment with neither accumulates no dead rows:

- **Email**: `email_outbox` — see `MailerService`/`OutboxWorker`, gated by `isEmailConfigured()`. Password-reset and invitation emails use the same table with `password_link_user_id` set (§5).
- **Web Push** (#310): `push_subscriptions` (per-device registration) + `push_outbox` (delivery queue) — `PushService`/`PushWorker`, gated by `isPushConfigured()` (`VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY` both set; generate a pair with `npx web-push generate-vapid-keys`).
- **Native push**: `device_push_tokens` (per-device registration) + `native_push_outbox` (delivery queue) — `NativePushService`/`NativePushWorker`, gated by `isNativePushConfigured()`. See below.

`NotificationService.notifyWithin()` is the single seam: inside the SAME transaction as the notification row, it inserts one `email_outbox` row (if email is configured and the recipient has an address), one `push_outbox` row **per active subscription** the recipient has registered (a person with Web Push on two browsers gets it on both), and one `native_push_outbox` row **per active device token** the recipient has registered (a person with the mobile app on two devices gets it on both). Any channel's write failing rolls back the whole notification — a notification that exists is a notification whose delivery intents are durably recorded, never a phantom promise.

**Live updates.** Once the transaction of a notification is committed, `notifyWithin()` also publishes a `notification` event for that person on the `EventBus`. A rollback drops the event. The event carries no content. In the web app `useLiveUpdates()` (`frontend/src/hooks/useLiveUpdates.ts`), mounted by the layout, listens on `GET /events/stream` and refreshes the data of the open page, after a random wait of up to two seconds, because publishing a schedule reaches everybody at the same moment. Only a visible tab holds a connection. After an interruption the page is refreshed once. The mobile app has no stream: its session travels in a header, which `EventSource` cannot send. There, and while a stream is down, the bell asks every two minutes. A service that commits by hand must end with `commit(connection)` from `utils/transaction.ts`, or its events are not sent.

**Status changes.** The status of an assignment changes only through `confirm`, `decline` and `complete`, and `AssignmentStateMachine` holds the legal steps: pending to confirmed or cancelled, confirmed to completed or cancelled. Only a pending assignment can be declined: a person gives up a confirmed shift through a swap or time off, and a planner can still remove them from it. The status of a schedule changes only through `publish` (drafts only) and `archive`. A step the current status does not allow answers 409, and a `status` in either `PUT` answers 400. A manager can confirm an invitation for the person who has not answered it, from the staff window of the shift.

**Archiving.** `ScheduleService.archiveSchedule` closes a schedule for good. Once its last day has passed, the same transaction turns confirmed assignments into completed ones, does the same for an unanswered invitation whose person has attendance on it, cancels the other invitations and drops a re-plan nobody decided. Before that day it answers 409 while an assignment is still pending or confirmed. Nothing on an archived schedule can change afterwards: every write to its shifts and assignments takes a lock from `services/archivedSchedules.ts`, which refuses it with 409, and a solve that ends after the archiving writes nothing. Completed work cannot be swapped either. The schedule can still be duplicated.

**Which assignments count.** Two fragments in `backend/src/utils/sql.ts` hold the answer. `ACTIVE_ASSIGNMENT` (pending, confirmed, completed) is what takes a seat and a person's time: capacity, overlaps, rest, consecutive days, weekly hours, generation, calendars. `WORKED_ASSIGNMENT` (confirmed, completed) is what the hours and cost reports and the dashboard hours add up. They count shifts, future ones included, so they are called scheduled hours; worked hours come from punches and are in the timesheet. Neither fragment looks at the shift, because cancelling a shift (`PUT /shifts/{id}` with `status: cancelled`) cancels the open assignments on it in the same transaction, and is refused with 409 once somebody has worked it. A query that starts from the shifts and plans, staffs or counts them adds `liveShift()`, from the same file; `findUnplaceable` refuses a cancelled shift to everybody. The shift lists and the schedule page still show it, as cancelled. The cost report also gives, per department, how many people have no hourly rate and so add no cost. A query names statuses itself only where the row can still be changed, as in swaps and re-plans.

**Changes to published shifts.** `withShiftNotices()` (`services/shiftNotices.ts`) is the one place that decides who hears about them. Assigning, cancelling, declining or deleting an assignment, editing or deleting a shift, and applying a replan proposal all run inside it. It compares who is on the published shifts before and after the change and writes one notification per person, in the same transaction, listing the shifts they gained, lost or had moved. Drafts are silent, and so is a person's own action. When someone declines a shift, pending or confirmed, the department manager is told as well (without one, whoever created the schedule), with a link that opens the staffing of that shift. On-call periods follow the same rules in `OnCallService`: a person is told when they are put on call, when the period moves, and when it is deleted or they are taken off it. Notification links must be pages of the web app; `shiftNotices.test.ts` checks them against `routes.ts`.

**Skills about to expire.** `SkillExpiryWorker` runs every hour and warns active people whose skill ends within 30 days, once per end date. `user_skills.expiry_notified_for` holds the date the notice was about, so a renewal gets its own notice.

```text
GET    /notifications/push/public-key     VAPID public key + `enabled` flag (always 200, never 404 — an
                                                unconfigured deployment answers `enabled: false` so the SPA can
                                                hide the toggle rather than surface a broken feature)
POST   /notifications/push/subscribe      register/reactivate a device's Web Push subscription
DELETE /notifications/push/subscribe      deactivate a device's Web Push subscription
POST   /notifications/push/device-token   register/reactivate a mobile client's native push device token
DELETE /notifications/push/device-token   deactivate a mobile client's native push device token
```

**Delivery**: `PushWorker` polls `push_outbox` the same way `OutboxWorker` polls `email_outbox` (interval poll, `FOR UPDATE SKIP LOCKED` batch claim so multiple backend replicas coexist safely, retries up to 5 attempts). The one real difference: a send failing with HTTP 404/410 means the push service has permanently discarded the subscription (uninstalled, permission revoked, endpoint rotated) — that subscription is deactivated immediately rather than retried, since retrying a permanently-gone endpoint would just burn attempts until the generic cap kicked in anyway.

**Frontend**: `usePushNotifications()` (`frontend/src/hooks/usePushNotifications.ts`) resolves subscription state by asking the browser's `PushManager.getSubscription()` first — the server only knows which endpoints it has been told about, and a browser can silently drop a subscription without ever telling it, so the browser is the source of truth for "is this device currently subscribed," not the backend. The toggle lives in Settings → Personal (`WebPushToggle.tsx`), deliberately separate from the pre-existing "Push Notifications" preference checkbox: that checkbox is a stored preference ("do I want push at all"), this is the per-device subscription mechanic ("has this specific browser completed the one-time subscribe step") — the two can legitimately disagree. `public/service-worker.js` handles the `push` event (shows the notification the payload describes) and `notificationclick` (focuses an already-open tab rather than piling up duplicates, falling back to opening one). It sends the open tab the notification's link, and `PushClickNavigation` moves the router there.

### Native (mobile) push

A genuinely separate transport from Web Push above, not a reuse: `PushService`/`PushWorker` speak VAPID/`web-push` to a browser's `PushManager`, a mechanism that does not exist inside a Capacitor WebView (no browser Push API). Native push instead needs a device token from Apple Push Notification service (iOS) or Firebase Cloud Messaging (Android), obtained on the client via `@capacitor/push-notifications`, and delivered server-side directly to APNs/FCM.

`NativePushService` (`backend/src/services/NativePushService.ts`) owns `device_push_tokens` CRUD (`registerToken` upserts by token — an app reinstall or OS-issued rotation updates the row in place rather than duplicating it) and `sendNativePush(device, payload)`, which dispatches to FCM's legacy HTTP API for `platform: 'android'` or to APNs (a bearer JWT, ES256-signed with `jsonwebtoken`, refreshed roughly hourly) for `platform: 'ios'`. `isNativePushConfigured()` is true when EITHER transport has credentials (`FCM_SERVER_KEY`, or all of `APNS_KEY_ID`/`APNS_TEAM_ID`/`APNS_PRIVATE_KEY`/`APNS_BUNDLE_ID`) — a deployment can ship one platform before the other. A send attempted for a platform with no credentials fails loudly with a descriptive error rather than doing nothing; no real FCM/APNs credentials ship with this repository, so both providers are implementation-and-fixture-only here, unverified against a live account.

**Delivery**: `NativePushWorker` polls `native_push_outbox` with the same shape as `PushWorker` (interval poll, `FOR UPDATE SKIP LOCKED`, 5 retries). The one real difference from the Web Push worker: a `NativePushGoneError` (FCM reporting `NotRegistered`/`InvalidRegistration`, or APNs reporting `Unregistered`/`BadDeviceToken`) deactivates the device token immediately instead of retrying — each vendor signals "this token is permanently invalid" in its own response shape rather than a shared 404/410, so the worker relies on a typed error the provider throws instead of an HTTP status code.

**Mobile client**: `frontend/src/services/nativePushService.ts` runs only under `Capacitor.isNativePlatform()`, and only in a build made with `REACT_APP_NATIVE_PUSH=true` (§7g "Native push"). `registerForNativePush()` is called once, right after a successful login (`AuthContext.tsx`) — the same lifecycle point the mobile auth flow's token persistence hooks into (§5 "Mobile client:
token-based variant"). It requests push permission, calls `PushNotifications.register()`, and on the plugin's `registration` event POSTs the token to `/notifications/push/device-token`. A `pushNotificationActionPerformed` tap opens the notification's link, or the start page when it has none.

---

## 7d. Outbound webhooks

An administrator can register HTTP endpoints, in Settings → Webhooks while the `integrations` module is on, that receive a signed POST when a `WebhookEventType` fires: `schedule.published`, `assignment.confirmed`, `approval.decided`.

```text
GET    /webhooks                    list the subscriptions
POST   /webhooks                    create — { url, eventTypes[] } — returns the raw secret ONCE
PUT    /webhooks/:id                update url / eventTypes / isActive
DELETE /webhooks/:id                delete
GET    /webhooks/:id/deliveries     delivery log (status, attempts, responseStatus, lastError), capped [1, 200]
```

All routes require `settings.manage`. The screen shows the secret once, after the webhook is added; a lost secret means deleting the webhook and adding it again.

**Same transactional-outbox shape as email/push**: `WebhookService.dispatch(eventType, payload, conn?)` enqueues one `webhook_deliveries` row per active matching subscription — the optional `conn` lets a call site enqueue inside its own transaction, the same seam `NotificationService.notifyWithin` offers. `ApprovalDecisionService.decidePendingApproval` uses it, so a decision and its deliveries commit together. `ScheduleService.publishSchedule` and `AssignmentService.confirmAssignment` dispatch after their own commit, best-effort (`.catch(...)`, not awaited).

**Signing and delivery**: `signPayload(secret, rawBody)` produces `X-Webhook-Signature: sha256=<hex>` via HMAC-SHA256, so a subscriber can verify the request came from this deployment. The secret is stored in **plaintext** in `webhook_subscriptions` — deliberately, unlike the kiosk/refresh-token pattern: `WebhookWorker` must reproduce the same signature the subscriber verifies, which needs the raw secret at delivery time, not a one-way hash of it (the standard shape for webhook secrets, e.g. Stripe, GitHub). `WebhookWorker` polls `webhook_deliveries` the same way `OutboxWorker`/`PushWorker` poll their tables (interval poll, `FOR UPDATE SKIP LOCKED` batch claim, unref'd timer), but backs off exponentially on failure instead of retrying every poll: `next_attempt_at` is pushed forward by `min(2^attempts, 60)` minutes, since an endpoint that's down tends to stay down, up to `MAX_ATTEMPTS = 6` before a delivery is marked `failed`. Unlike email/push, there is no "is this configured" gate — a delivery row only exists because `dispatch()` already found a matching active subscription, so the worker always polls.

---

## 7f. Frontend internationalization (i18n) and RTL

The frontend uses `react-i18next` (over `i18next`). It replaced an earlier homegrown
`I18nContext`/`messages.ts` pair that was wired into `App.tsx` but never actually called
from any page — this is the layer that made it real.

**Setup**: `frontend/src/i18n/index.ts` initializes `i18next` with `initReactI18next` and
`i18next-browser-languagedetector`. English (`en`) is the fallback/source language —
every key is guaranteed to exist there. `App.tsx` imports `./i18n` once for its side
effect (no provider component needed; `useTranslation()` reads the initialized singleton
directly), and `frontend/src/setupTests.ts` does the same so any test that renders a
component using `useTranslation()` works without importing the module itself.

**Catalogs**: `frontend/src/i18n/locales/{en,it,ar,es}/translation.json`. Keys are **flat
dotted strings** (`"auth.signIn"`), not nested JSON objects — `keySeparator: false` in
the `i18next.init()` config is what makes the dot part of the literal key instead of a
path into a nested tree. This mirrors the old `messages.ts` convention on purpose, so a
key lookup reads the same way it always did. Arabic (`ar`) is the one RTL locale shipped
today.

**Organization translation overrides**: `frontend/src/i18n/organizationOverrides.ts`
exports `applyOrganizationOverrides(locale, overrides)`, which layers a caller-supplied
`Record<string, string>` over the shipped base catalog for one locale via
`i18next.addResourceBundle(locale, 'translation', overrides, true, true)`, so an
organization can rename or correct a string without a code deploy.

The backend half is `translation_overrides`: one row per `locale`, whose `overrides` JSON
column holds the whole map. `GET /i18n/overrides?locale=xx` (`routes/i18nOverrides.ts`)
returns that map to any authenticated caller — it needs no special permission, since it is
what every signed-in user's own frontend calls to render itself, not an admin surface. The admin CRUD alongside it
(`/i18n/overrides/admin*`) reuses the existing `settings.manage` permission, the same
class of system-configuration act SSO provider CRUD already sits in.

`AuthContext` calls `GET /i18n/overrides` and `applyOrganizationOverrides` once the
authenticated user is known — on login and on mount — and again on every `i18next`
`'languageChanged'` event, so switching locale fetches the overrides of the new locale.
It does not run before login, because the endpoint needs a session: the Login page stays
on the shipped base catalog only. The Settings → Translations tab (`settings.manage`-gated)
manages the override rows.

**RTL**: `frontend/src/i18n/DirectionSync.tsx`, mounted once in `App.tsx`, reactively sets
`dir` and `lang` on `<html>` from the active i18next locale (`dir="rtl"` for Arabic). It
targets `<html>` rather than a nested wrapper so anything rendered outside the React tree
(Bootstrap modals, portals) still inherits the correct writing direction. `dir` alone
does not mirror Bootstrap: its default build defines the utilities (`ms-*`, `me-*`,
`text-start`, `text-end`, ...) as physical properties (`.ms-2` is `margin-left`). So
Bootstrap is linked, not bundled: `index.tsx` imports both `bootstrap.min.css` and
`bootstrap.rtl.min.css` as URLs, and `i18n/bootstrapStylesheet.ts` attaches the one
matching the direction — at startup, before the first render, and again from
`DirectionSync` on every locale change, keeping the old sheet until the new one has
loaded (#845). The link is the first stylesheet in `<head>`, so the app's own CSS still
overrides it. `frontend/src/index.css`
carries a documented `[dir='rtl']` override block for the handful of physical (non-logical)
properties the app's own CSS still uses (`.sidebar`'s `left`/`border-right`,
`.main-content`'s `margin-left`, and their phone-width variants: the closed drawer
slides out to the right and the content takes the full width, #947) — new custom CSS should prefer logical properties
(`margin-inline-start`, ...) over adding to that list. `frontend/e2e/layout.spec.ts`
opens the dashboard, the shifts and the schedule in Arabic at phone width and checks that
they fit, that the heading is not covered and that the Bootstrap spacing is mirrored. No
test opens the other pages in Arabic.

**Locale switcher**: `frontend/src/components/LocaleSwitcher.tsx`, mounted in
`components/Layout/Header.tsx` next to `ThemeToggle`, so it is visible on every
authenticated page. Selecting a locale calls `i18n.changeLanguage()`, which
`i18next-browser-languagedetector` persists to `localStorage` (key `locale`, same
convention the old context used) and re-renders every mounted `useTranslation()`
consumer, including `DirectionSync`.

**What is translated**: every text a person reads in the web app. Code, comments and
documentation stay English, and so do messages that come from the server.

**Lint enforcement**: `frontend/eslint.config.js` enables `eslint-plugin-i18next`'s
`i18next/no-literal-string` rule for all of `frontend/src` except the tests. With
`mode: 'jsx-only'` it checks JSX text and attribute values such as `title`, `aria-label`
and `placeholder`; a text built outside JSX is not seen by it.
The rule config also documents (in the file itself) why its `words`/`jsx-attributes`
options repeat the plugin's own defaults — passing a partial options object replaces
those defaults outright rather than merging with them.

---

## 7g. Mobile app (Capacitor)

`mobile/` is an npm workspace member wrapping the existing frontend in
[Capacitor](https://capacitorjs.com/) to produce native iOS and Android app shells,
reusing the frontend's component/hook/service layer entirely rather than maintaining a
second UI codebase (the technology decision behind this: Capacitor over Expo/React
Native, see the architectural decision that motivated this workspace).

**Layout**: `mobile/capacitor.config.ts` declares `appId: 'com.staffscheduler.app'`,
`appName: 'Staff Scheduler'`, and `webDir: 'www'`. `webDir` is local to `mobile/`, not a
path into `../frontend/build`, because Capacitor resolves `webDir` relative to the
Capacitor project itself and expects the web assets to already live inside the native
project tree it generates there — pointing `webDir` at a sibling directory works for
`cap sync` but breaks `cap open ios`/`cap open android`. The standard pattern for a
monorepo with the web app in a sibling package is therefore a build step that builds the
frontend, copies its output into a local `www/`, then syncs — not fighting the tool into
reading `webDir` from outside its own project.

**Scripts** (`mobile/package.json`):

```bash
REACT_APP_API_URL=https://api.example.com/api/v1 \
npm run build --workspace=mobile   # API-URL check -> frontend build -> copy into mobile/www -> cap sync
npm run sync --workspace=mobile    # cap sync only (both platforms)
npm run open:ios --workspace=mobile      # open the Xcode project
npm run open:android --workspace=mobile  # open the Android Studio project
```

`build` first runs `mobile/scripts/check-api-url.mjs`, then `npm --prefix ../frontend run build` (not `npm run build --workspace=frontend`,
which only resolves from a workspace-aware root context, not from inside a package
directory), then `mobile/scripts/copy-web-assets.mjs` (copies `frontend/build` over
`mobile/www`), then `npx cap sync`.

**Configuration** — two settings are required for the app to reach the API at all:

- **`REACT_APP_API_URL`** must be the backend's absolute `https` API base, including the
  version prefix (e.g. `https://api.example.com/api/v1`), in the environment of the mobile
  build. The API must be served over https for the app, development included: the Android
  WebView runs the app at `https://localhost` with no cleartext or mixed-content allowance,
  so it blocks every request to an `http` API.
  The frontend's default is the relative `/api/v1`, which inside a WebView resolves
  against the app's own bundled asset server, so every call would miss the backend. The
  value is baked into the bundle at build time, so `check-api-url.mjs` makes
  `npm run build --workspace=mobile` fail before building when the variable is unset or
  not an absolute `https` URL.
- **`CORS_ORIGIN`** on the backend is a comma-separated list of exact origins. The
  WebViews call the API from their own origins — `capacitor://localhost` on iOS and
  `https://localhost` on Android — so both must be appended after the web app's origin,
  which stays first (SSO redirects there, password links open it and WebAuthn derives its
  relying-party ID from it): `CORS_ORIGIN=https://app.example.com,capacitor://localhost,https://localhost`.
  The CORS policy allows the `X-Client-Type` request header that selects the mobile
  token-in-body auth mode (§5 "Mobile client: token-based variant"); without it the
  browser would fail the login and refresh preflights.

**Native push** is off unless the build sets `REACT_APP_NATIVE_PUSH=true` (baked in at
build time like `REACT_APP_API_URL`); without it the app never calls the push plugin and
simply receives no native notifications (Web Push in the browser is unaffected). It is
opt-in because the plugin's native `register()` needs the platform's push configuration:
on Android it calls Firebase Messaging unconditionally, and without Firebase configured
that exception escapes the native bridge and crashes the app right after login — a
JavaScript `try` cannot catch it. Enable it only in a build that has:

- **Android**: the Firebase project's `google-services.json` in `mobile/android/app/`
  (the Gradle build applies the Google services plugin only when that file exists).
- **iOS**: the Push Notifications capability on the App target, which adds the
  `aps-environment` entitlement, and an APNs key configured on the backend (§7c).

```bash
REACT_APP_API_URL=https://api.example.com/api/v1 REACT_APP_NATIVE_PUSH=true \
npm run build --workspace=mobile
```

**Native plugins**: `cap sync` registers native plugins from `mobile/package.json` only,
never from the frontend workspace that imports them. Every `@capacitor/*` package the
frontend imports (`@capacitor/preferences`, `@capacitor/push-notifications`) is therefore
also a dependency of `mobile/`, which is what puts it into
`android/capacitor.settings.gradle`, `android/app/capacitor.build.gradle` and
`ios/App/CapApp-SPM/Package.swift`. `mobile/scripts/capacitor-plugins.test.mjs` (run by
the root `npm run test:scripts`) fails when the two lists drift apart.

**Current state**:

- **iOS**: fully scaffolded — `mobile/ios/` is a real Xcode project (`App.xcodeproj`),
  generated by `npx cap add ios` and kept current by `cap sync`. Capacitor 8's default iOS
  template uses Swift Package Manager (`ios/App/CapApp-SPM`) rather than CocoaPods, so no
  CocoaPods installation was needed to scaffold or sync it in this environment.
- **Android**: scaffolded — `mobile/android/` is a real Gradle project
  (`build.gradle`, `settings.gradle`, the `app/` module, the Gradle wrapper), generated by
  `npx cap add android`. No CI job builds it on push or pull request; the
  manually-triggered `mobile-android-build` workflow builds an unsigned debug APK on demand
  (see **Release process** below). Building it locally needs a JDK and the Android SDK
  (Android Studio, or `./gradlew`). `cap add`/`cap sync` write the project without
  requiring Gradle to succeed.
- Placeholder app icon and splash screen assets are the Capacitor template defaults for
  both platforms (`mobile/ios/App/App/Assets.xcassets`,
  `mobile/android/app/src/main/res/**`); there are no custom branded assets.
- Auth flow (mobile-client token-in-body mode, see §5 "Mobile client:
  token-based variant"), responsive schedule/calendar views (phone-width
  agenda layouts on the pages a field user needs on shift), and push
  notifications (native device tokens delivered through FCM/APNs, see §7c)
  are all implemented. The release *process* below (versioning, signing,
  store metadata) is documented and scaffolded, but no actual store
  submission has occurred or can occur from this environment — that step
  needs a human with real Apple Developer / Google Play Console accounts.

**CI**: `mobile/` is covered by the root `npm install`/`npm ci` step (it is a workspace
member like `backend`, `frontend`, and `packages/*`), but has no lint/test CI job of its
own — its build scripts' tests (`mobile/scripts/*.test.mjs`) run with the root
`npm run test:scripts` in the backend job, and there is no application logic here to
verify beyond the frontend's own build, which the frontend CI job already covers. The `backend` and `frontend` CI jobs stay scoped to their
own `working-directory` and never touch `mobile/`. A separate, manually-triggered
`mobile-android-build` workflow (`.github/workflows/mobile-android-build.yml`) exists to
build an unsigned Android debug APK on demand — see **Release process** below.

### Release process

**Version numbers**: `mobile/package.json`'s `version` field is the single source of
truth, matching the convention `backend/package.json` and `frontend/package.json` already
follow. The two native projects each need that same value copied in, plus their own
monotonically-increasing build number:

| Platform | User-visible version | Build number (must strictly increase per store upload) |
|---|---|---|
| iOS | `MARKETING_VERSION` in `ios/App/App.xcodeproj/project.pbxproj` | `CURRENT_PROJECT_VERSION` in the same file |
| Android | `versionName` in `android/app/build.gradle` | `versionCode` in the same file |

`capacitor.config.ts` has no version field of its own (only `appId`/`appName`/`webDir`),
so it is not a sync target.

Keeping these in sync by hand is error-prone (four values across two generated project
files), so `mobile/scripts/version-bump.mjs` does it in one step:

```bash
npm run version:bump --workspace=mobile              # sync build numbers only,
                                                       # using the current package.json
                                                       # version
npm run version:bump --workspace=mobile -- 1.2.0      # also set the marketing version
                                                       # everywhere (package.json +
                                                       # both native projects)
```

It always increments both native build numbers by 1 (both stores reject a re-upload of
an unchanged build number even when the marketing version is identical), edits the three
files in place, and prints the resulting values. It does not commit, tag, or build
anything — review the diff (`project.pbxproj` and `build.gradle`) before committing a
release, same as any other generated-file change.

**Build → sync → archive sequence** (extends the `build`/`sync`/`open:ios`/`open:android`
scripts already documented above):

1. Bump the version (`npm run version:bump --workspace=mobile -- <version>`), commit the
   result as its own commit.
2. `npm run build --workspace=mobile`, with `REACT_APP_API_URL` set to the production
   API base (see **Configuration** above) — builds the frontend, copies it into `mobile/www`,
   runs `cap sync` for both platforms.
3. **iOS**: `npm run open:ios --workspace=mobile` opens the Xcode project. From there, a
   human with the Apple Developer account:
   - selects the "Any iOS Device" build destination,
   - `Product → Archive`,
   - once the archive succeeds, uses **Xcode Organizer** (`Window → Organizer`) to
     `Distribute App → App Store Connect → Upload`,
   - completes the submission's metadata and release notes in **App Store Connect**
     directly (App Store Connect, not this repository, is authoritative for release notes,
     screenshots, and the actual "Submit for Review" action).
4. **Android**: `npm run open:android --workspace=mobile` opens the Gradle project in
   Android Studio. From there, a human with the Google Play Console account:
   - `Build → Generate Signed Bundle / APK`, choosing **Android App Bundle**,
   - selects (or creates) the release keystore — see **Signing configuration** below,
   - the signed `.aab` is produced under `android/app/release/`,
   - uploads it to a release track (internal testing → closed → production) in the
     **Play Console**, where the store listing, screenshots, and rollout percentage are
     managed directly.

**Signing configuration** — never committed, same pattern as `backend/.env`:

- **Android**: `mobile/android/app/build.gradle` reads `storeFile`, `storePassword`,
  `keyAlias`, `keyPassword` from `mobile/android/keystore.properties` if that file exists,
  and falls back to Android's built-in debug signing config otherwise, so local builds and
  CI never need a real keystore. `mobile/android/keystore.properties.example` documents
  the expected keys and how to generate a release keystore with `keytool`.
  `keystore.properties`, `*.jks`, and `*.keystore` are all gitignored
  (`mobile/android/.gitignore`). A store-upload build requires the real
  `keystore.properties` (and the keystore file it points to) to exist locally, held only
  by whoever owns the release signing key — losing that keystore means never being able to
  publish an update to an app already live under it.
- **iOS**: Xcode manages signing through its own UI, not a plaintext file, so there is no
  equivalent committed-vs-gitignored file pair — it would be actively wrong to try to
  represent Apple signing state as a repository file. A human opening
  `mobile/ios/App/App.xcodeproj` in Xcode needs to configure, once, under
  **Signing & Capabilities**:
  - **Team**: their Apple Developer Team ID,
  - **Bundle Identifier**: already set from the scaffold to `com.staffscheduler.app` — must
    match the App ID registered in the Apple Developer portal,
  - **Provisioning Profile**: Xcode's "Automatically manage signing" generates and
    refreshes this from the selected Team, capability-gated profiles included. The Xcode
    project ships without an entitlements file, so the Push Notifications capability that
    APNs delivery needs (§7c) is not enabled in it; it is added under **Signing &
    Capabilities** before an iOS build can register for native push.

**App store metadata**: draft listing copy, category suggestions, and a screenshot
checklist live in `mobile/store-listing/README.md` — plain text/documentation, not
generated binary assets, ready to paste into App Store Connect / Play Console.

---

## 7h. Calendar feeds

Employees subscribe to their shifts from any calendar application that supports
iCal. A feed URL is a credential, so it is tied to a **named token** that can be
revoked on its own.

```text
GET    /calendar/tokens                 the caller's subscriptions, revoked ones included
POST   /calendar/tokens                 create a labelled token; the secret is shown once
DELETE /calendar/tokens/:id             revoke one subscription
GET    /calendar/feed.ics?token=…       the token owner's shifts
GET    /calendar/department/:id.ics?token=…   every shift of a department
GET    /calendar/aggregate.ics?token=…  shifts filtered by departments, roles, people and range
```

- Tokens are created and revoked in **Settings → Calendar**. A person may hold
  several, one per device or application; revoking one leaves the others
  working. Tokens do not expire and are never rotated in place.
- The three feeds authenticate by token, not by session cookie. The department
  feed requires the token's owner to hold `settings.manage` or to be the
  manager of that department; the aggregate feed re-resolves the owner's
  permissions and org-unit scope on every fetch, so a subscription never
  outlives the authority it was created with.
- The times of a feed are moments in UTC, which the calendar application shows
  in its own zone. They come from the clock times of the shifts read in the
  time zone of the installation (`TZ`, §10a).
- The page builds the address from `REACT_APP_API_URL`. When that is only a
  path, the address takes the host the page was opened from, so create a feed
  from the address the calendar application can reach.
- The three feeds send `ETag` and `Cache-Control: private, max-age=300` and
  honour `If-None-Match`. The `ETag` changes when any event of the feed does.

iCal is poll-based; how often a feed refreshes is decided by the client:

| Client | Shortest refresh |
|---|---|
| Google Calendar | about 12–24 hours, set by Google and not configurable |
| Apple Calendar | 5 minutes |
| Outlook desktop | 15–30 minutes |
| Thunderbird | 1 minute |

For immediate updates the SPA uses the SSE stream (§7c) instead.

---

## 8. Delegation framework

User A can grant User B a time-bounded subset of their own permissions.

```text
POST   /delegations           { delegateeId, permissionCodes, expiresAt, scopeOrgUnitId? }   # expiresAt: ISO 8601 with an offset
GET    /delegations           list own delegations (as delegator or delegatee), with the names of the people and of the org unit
DELETE /delegations/:id       revoke (delegator only)
```

Rules:
- Creating requires `delegation.manage` or `delegation.self`; revoking one's own delegation and listing one's own delegations only require authentication.
- `permissionCodes` must be a subset of the delegator's current permissions.
- The delegation's scope must lie inside the delegator's own scope for every delegated code: a delegator scoped to part of the organization cannot create an organization-wide (`scopeOrgUnitId` null) delegation, nor one scoped to a unit outside their scope (`422 DELEGATION_INVALID`).
- A delegation scoped to an org unit may carry only codes a unit can bound (`AccessPolicy.UNIT_SCOPED_PERMISSIONS`, derived from the authorization matrix: codes of unit-scoped or filtered operations that admit no `org` or `shared` one, counting codes checked in handlers). A scoped delegation of `role.manage`, `settings.manage`, `audit.read` and the like is refused (`422`): `role.manage` "for ward A" would still assign any role to anyone, so the scope would be decoration over an organization-wide grant.
  - Today that is `assignment.manage`, `attendance.approve`, `attendance.read`, `department.manage`, `loan.approve`, `loan.request`, `oncall.manage`, `policy.approve`, `report.manage`, `report.read`, `schedule.manage`, `schedule.optimize`, `schedule.publish`, `schedule.read`, `shift.manage`, `shiftswap.approve`, `timeline.read`, `timeline.read_all`, `timeoff.approve`, `user.read` and `user.read_all` — served to the Delegations page by `GET /delegations/delegable-for-unit`, which offers only those codes once a unit is set.
  - Not delegable for one unit, besides the administrative codes (`role.manage`, `settings.manage`, `audit.read`, `approval.manage`, `policy.read`, `policy.manage`, `payroll.manage`, `privacy.manage`, `responsibility.*`, `org_unit.manage`): `employee.read` and `employee.manage` (the organization-wide skills catalog, contract catalog reads and employee imports), `user.manage` (vCard import), `org_unit.read` (the org tree) and `preferences.manage` (the contract catalog). Each admits an operation that is organization-wide, so a scope on the delegation would not bound it. The list is derived from the authorization matrix, not maintained by hand.
- Only one's own authority passes on: a code the delegator holds only through someone else's delegation cannot be delegated again (`422`), consistent with resolution, which caps each delegation at the delegator's role codes.
- Delegated codes apply only inside the delegation's scope (`AccessPolicy.scopeFor`, §5): a delegatee holding `schedule.manage` for unit A through a delegation gets `404` on unit B's schedules. A code the delegatee also holds through a role reaches the union of both scopes. At resolution time each delegation is capped by what the delegator still holds — their codes and their scope — so a delegator whose authority narrowed cannot keep handing out the wider one, and a deactivated delegator hands out nothing.
- A delegated approval permission also covers the requests waiting on the delegator: the delegatee sees them in the approvals inbox and may decide them (§9b).
- Self-delegation is rejected.
- Expired delegations are excluded automatically from `getEffectivePermissions`.
- Every grant/revoke writes an `audit_logs` entry.

---

## 9. Approval workflows

Multi-step approval chains per change type. Each `approval_workflows` row holds an ordered list of `approval_steps`.

```text
GET    /approval-workflows            list all (approval.manage)
POST   /approval-workflows            create
GET    /approval-workflows/:type      get by change type
PUT    /approval-workflows/:id        update, for requests filed from now on
DELETE /approval-workflows/:id        delete; open requests keep their steps
POST   /approval-workflows/escalate  run an escalation check now
```

Steps are decided in order: a request is approved once every step is. `auto_approve_for_owner` decides what happens when a step belongs to the person who made the request: on, `ApprovalDecisionService.createPendingApprovalForStep` marks the step it opens and `approveOwnStep` approves it at once through the request's own service; off, the step waits for a decision like any other. This holds for every step of every request type. If the approval cannot be applied (for example a swap that breaks working-time rules), the request stays pending. A decision, its effect on the request and the opening of the next step are one transaction: if any part cannot be applied (nobody can decide the next step, the absence is already recorded), nothing is, and the step stays open; of two people deciding at once, the second gets 409. Cancelling a request closes its open step as `skipped` in the same transaction (`ApprovalDecisionService.cancelRequest`), so it leaves the approver's inbox. Everything a decision reads inside its transaction uses that transaction's connection, so decisions cannot exhaust the pool by waiting for a second one. `ApprovalDecisionService.processEscalations()` passes each step whose `escalate_after_hours` deadline has passed to the next manager above its assignee, walking up the org tree and passing over anyone who is a party to the request or deactivated; when there is no such person, the step stays with its assignee. `EscalationWorker` runs it on every replica each `ESCALATION_INTERVAL_MS` (five minutes by default, `0` turns it off), and `POST /approval-workflows/escalate` runs it by hand. The guarded update of each row makes overlapping runs hand a step over once, with or without Redis. These, along with `ApprovalWorkflowService` (CRUD for `approval_workflows`/`approval_steps`), used to be one `ApprovalEngineService` class — split into workflow configuration, approver resolution, and decision/escalation execution, each with its own single responsibility.

The steps can be changed, and a workflow deleted, at any time. A request is decided by the steps it was filed under, to the end, and escalates by their deadlines; requests filed after the change take the new ones. Steps are never deleted, because the requests point to them: the replaced ones move to an `approval_workflows` row whose `change_type` is empty, and a deleted workflow becomes such a row. No list or lookup returns those rows. The next step is therefore the one after the current step in the current step's own row, not in the workflow of that type.

Whoever a step is assigned to gets one `approval.requested` notification linking to `/approvals/pending`, written with the step in one transaction: when a request is filed, when an earlier step is approved, when a step escalates and when the head of a unit hands it to a member. The notification says who asks and for what: the dates of an absence, or the date, hours and department of both shifts of a swap (`describeRequest` in `requestDescriptions.ts`, which also words the swap notifications). A requester who is their own approver is not told. Opening a step to a whole unit tells nobody.

Change types: `TimeOff.Request`, `Loan.Request`, `ShiftSwap.Request` and `Policy.Exception`, each used by the feature of that name. Each has one workflow, and any other type answers `400`. While a type has none, a new request of it is refused with `409`, as is accepting a swap or claiming an offer: nobody could ever decide it (`ApprovalWorkflowService.requireWorkflow`).

Valid `approverScope` values for `approval_steps`:
- `policy_owner` — the user who owns the policy being acted on
- `unit_manager` — manager of the org unit in context
- `unit_manager_chain` — walks up the org tree to the first unit with an active manager
- `unit_structure` — assigns the decision to the org unit as a whole rather than a single person; the unit's head then chooses to keep, delegate, or open it — see [9b](#9b-structure-vs-person-decision-delegation)
- `company_role` — any active user holding `approverRoleId`
- `company_user` — a specific user identified by `approverUserId`
- `responsibility_rule` — the person the [responsibility rules](#9a-responsibility-matrix) for `approverPermissionCode` name first; the step needs that code

`ApproverResolutionService.subjectContext` builds what a step is resolved against, the unit, departments and roles of the person who files the request, for all four types and for the authority page. The unit is their primary one, or the lowest membership id in older data without a primary. Two requests add something of their own: a loan is decided by the head of the unit that receives the person (`unit_...` scopes), and a policy exception by the owner of the policy (`policy_owner`). Rules always match on the person who files the request, for a loan too.

No scope ever returns a deactivated account. A step that would reach only one is refused like a unit without a manager.

Every `pending_approvals` row belongs to exactly one entity — `time_off_request_id`, `employee_loan_id`, `shift_swap_request_id`, or `policy_exception_id` (a `CHECK` constraint enforces exactly one is set). Time-off, employee-loan, shift-swap, and policy-exception approve/reject route through the same `ApprovalDecisionService.decidePendingApproval` instead of each having its own bespoke authorization check.

**What an approved absence does.** `TimeOffService.applyApproval` runs in the transaction of the final decision: it writes the `user_unavailability` row, takes the person off the on-call periods it overlaps from today on and tells the manager of each department which to cover (`on_call.uncovered`, sent to the approver where there is no manager), cancels the assignments the person still has on the shifts it overlaps from today on, and sends one `shift.uncovered` notice naming those shifts, with a link to the staffing of the first (`/shifts?staff=<id>`). The shifts are then open and count as uncovered like any other. A planner with `timeoff.approve` over the person can also record the absence directly (`POST /time-off` with `userId`, for a sick call): there is nothing left to decide, so it is approved as it is saved and skips the workflow. Naming oneself files an ordinary request, so nobody approves their own absence this way. Both responses list the shifts in `uncoveredShifts`.

**A part of a day.** An absence may name its hours (`startTime` and `endTime`, for a single date only). It keeps the person off the shifts and on-call periods that start on that date and overlap those hours, and off no other: `UNAVAILABLE_FOR_SHIFT_SQL` (`utils/sql.ts`) is that rule for manual assignment, the list of available people, swaps, on-call periods and the absence itself, and the generator receives the shifts it matches as `unavailable_shift_ids`. A shift is never split: one that overlaps by an hour is opened whole. Two parts of the same date cannot both be approved; whoever is away for both asks for the whole day.

<<<<<<< HEAD
**Public holidays where people plan.** The week and month views of the Schedule page name the holidays of the chosen department's org unit next to the date, or those of every department's unit when none is chosen and the page does not ask for one. They are read from `GET /api/org/units/:id/holidays`, for holders of `org_unit.read`. A holiday does not stop anyone from planning that day.
=======
**Public holidays where people plan.** The week and month views of the Schedule page name the holidays of the chosen department's org unit next to the date, or those of every department's unit when none is chosen. They are read from `GET /org/units/:id/holidays`, for holders of `org_unit.read`. A holiday does not stop anyone from planning that day.
>>>>>>> origin/docs/788-reference-matches-code

**The leave balance.** `LeaveService.usage` answers, for each year a period touches, the entitlement, the days of approved vacation and the days the period uses. It is what the request form shows before sending (`GET /time-off/leave`) and what each pending vacation carries as `leave` in the list of requests. The count is one function, `daysUsed`: every day of the period, weekends included because nothing records which weekdays a person works, less the public holidays of the org unit that is primary for the person and of the units above it; a part of a day counts half. Only the type `vacation` uses leave. The balance informs and never refuses a request. Entitlements are set per person (`PUT /employment-contracts/users/:userId/leave`, `preferences.manage`), hold from their year until a later one, and nothing accrues or carries over. Public holidays change the count of leave, not the planning: shifts on them are staffed like any other.

**Withdrawing approved leave.** `POST /time-off/:id/cancel` also accepts an approved request, by the requester and until the day before it starts (409 after that). The request becomes `cancelled`, its `user_unavailability` row is deleted, and whoever approved it gets a `time_off.withdrawn` notice. Shifts the absence cost stay open, because someone else may already have them.

**Days a person cannot work.** `UnavailabilityService` lets people declare days for themselves (`/time-off/unavailability`). There is no approval, because a declaration never takes anyone off a shift: days on which the person already has a shift or is on call are refused with a 409, and go through time off instead. The manager of the person's primary unit is told. Whoever holds `timeoff.approve` over the person sees the declaration on the Time off page and can remove it; the person then gets an `unavailability.removed` notice. Planners, swaps and both engines read the same `user_unavailability` rows as for an absence. A row that a request points to belongs to that request, so it is neither listed nor removable here, and leave approved for exactly the declared days takes the row over.

---

## 9a. Responsibility matrix

The responsibility matrix maps `(subject group × permission code) → responsible org unit`, supporting multiple offices holding the same responsibility over different subordinate groups. A rule does one thing: it chooses who is asked at an approval step whose scope is `responsibility_rule` and whose code is the rule's. It grants no permission. No workflow has such a step until an administrator adds one, and the page says so.

```text
GET    /responsibility-rules              list rules (responsibility.read)
POST   /responsibility-rules             create rule (responsibility.manage)
GET    /responsibility-rules/options     permission codes, departments and roles a rule can name (responsibility.read)
GET    /responsibility-rules/resolve     resolve responsible user IDs (responsibility.read)
GET    /responsibility-rules/:id         get one (responsibility.read)
PUT    /responsibility-rules/:id         update (responsibility.manage)
DELETE /responsibility-rules/:id         delete (responsibility.manage)
```

**Subject types** (`subjectType`):
- `org_unit` — rule applies when the subject belongs to a specific org unit (`subjectId` = org unit ID)
- `department` — rule applies when the subject belongs to a department
- `role` — rule applies when the subject holds a role
- `all` — rule applies globally regardless of group membership (`subjectId` must be null)

A permission code or a subject that does not exist is refused with 400: the rule would be saved and never match. The page offers both from lists, and of the codes only those an approval step looks rules up by.

**Resolution algorithm** (`GET /responsibility-rules/resolve?permissionCode=...&orgUnitId=...&departmentIds=1,2&roleIds=5`):
`ResponsibilityRuleService.resolveResponsibleUsers(ctx)` builds a single query covering all applicable subject conditions (org_unit OR department OR role OR all), joins the matching rules to `user_org_units` of the responsible org unit, and returns each user ID once: the members of the unit named by an `org_unit` rule first, then by a `department`, a `role` and an `all` rule, the newest rule first within a type, and the lowest user ID first within a unit. An approval step asks the first of them. The optional `delegatedToRoleId` on a rule further filters to members who also hold that role.

Limits: `departmentIds` and `roleIds` are capped at 100 entries each.

Required permissions: `responsibility.read` (read), `responsibility.manage` (write). Both are granted to the Manager role by default.

---

## 9b. Structure-vs-person decision delegation

Any workflow-routed decision — time off, employee loan, shift swap or policy exception — can be assigned to an org unit as a whole (`approverScope: 'unit_structure'`) instead of a single person. `pending_approvals.assigned_to_org_unit_id` holds the unit; `assigned_to_user_id` defaults to that unit's head (`org_units.manager_user_id`) so the decision is immediately actionable without the head having to "claim" it first.

The unit head then has three choices for a decision still sitting with them:

```text
POST /pending-approvals/:id/keep               keep and decide it personally (idempotent)
POST /pending-approvals/:id/delegate            { targetUserId } — hand it to one member of the unit
POST /pending-approvals/:id/open-to-structure   any member of the unit may now decide it
GET  /pending-approvals/:id/chain               chain of command for this decision
```

`GET /pending-approvals` says what each request is about in `description`, a sentence with names, dates and departments. The notices to approvers and borrowed employees carry the same sentence (`services/requestDescriptions.ts`).

Every keep/delegate/open-to-structure action appends one row to `decision_reassignments` (`action`, `actor_user_id`, `target_user_id`, `created_at`) — an append-only audit trail, never overwritten. `GET .../chain` assembles: the assigned org unit and its head, the full `decision_reassignments` history in order, the current assignee, and who ultimately decided it (`pending_approvals.decided_by_user_id`).

**Authorization**:
- Deciding: `DecisionAuthority` (`services/access/DecisionAuthority.ts`) answers for the inbox, its badge, the time-off and swap lists and the decision alike: the current assignee; once opened, any member of `assigned_to_org_unit_id`; and anyone to whom the assignee has delegated the matching permission (`timeoff.approve`, `loan.approve`, `shiftswap.approve`, `policy.approve`), while the delegation is active and for requests inside its scope (§8). Membership and delegation never let someone decide a request they made or are a party to. On `GET /time-off` and `GET /shift-swap` each row carries the answer as `pendingApprovalId`: the open step the caller may decide, or `null`. The two pages show Approve and Reject only where it is set, and send the decision with its note to `/pending-approvals/:id/...`.
- Keeping/delegating/opening: only the unit's head (`requireStructureHead` — verifies `org_units.manager_user_id === headUserId`, and that the decision is still `pending`).
- Viewing the chain: deliberately broader than deciding it — the original proposer, whoever may decide it, whoever already decided it, and any member of the assigned structure (regardless of whether it has been opened to the whole team yet), since "who is this decision with" is exactly what an affected team member needs to see.

`approve`/`reject` on `/pending-approvals/:id/...` are entity-agnostic: they inspect which of the four entity FKs is set on the `pending_approvals` row and dispatch to the matching service (`TimeOffService`, `EmployeeLoanService`, `ShiftSwapService` — note `ShiftSwapService.decline`, not `.reject` — or `PolicyExceptionService`), via the shared `dispatchPendingApprovalDecision` helper (`src/services/PendingApprovalDispatch.ts`).

---

## 9c. Shift swaps

```text
GET    /shift-swap                    list the caller's requests; shiftswap.approve also lists those inside its scope; optional startDate and endDate, the days of the two shifts (authenticated)
POST   /shift-swap                    propose a swap (authenticated)
GET    /assignments/:id/swap-candidates  eligible target assignments for one of the caller's own assignments (authenticated)
POST   /shift-swap/:id/respond        the target accepts or declines (identity-gated: target only)
POST   /shift-swap/:id/approve        manager approves (shiftswap.approve)
POST   /shift-swap/:id/decline        manager declines (shiftswap.approve)
POST   /shift-swap/:id/cancel         requester withdraws (own request only)
GET    /shift-swap/open               open shift board, scoped to units the caller may see (authenticated)
POST   /shift-swap/open               post one of the caller's own assignments as an open offer (authenticated)
POST   /shift-swap/open/:id/claim     claim an open offer by offering an assignment back (authenticated)
POST   /shift-swap/open/:id/cancel    withdraw the caller's own open offer (own offer only)
```

**Two gates, not one**: `pending_target → pending → approved | declined | cancelled`, with `declined` reachable from either gate. `pending_target` is the state before the target has responded — only they can accept or decline it, gated on identity (`respondAsTarget`) rather than a permission code, since agreeing to swap your own shift isn't a manager privilege. A target decline ends the request immediately, recording `declinedBy: 'target'`; there is nothing left for a manager to decide. Accepting moves the request to `pending`, which now means "target accepted, awaiting manager" rather than the request's original "just submitted" meaning — only then is the first `pending_approvals` row created (via `ApprovalDecisionService.createPendingApprovalForStep`, change type `ShiftSwap.Request`) and `approve`/`decline` become available, recording `declinedBy: 'manager'` on a manager refusal. `cancel` is available to the requester at either gate.

`ShiftSwapService.create()` runs an approver dry run up front so a request that can never be routed fails immediately rather than stranding the target with something to accept that can never be approved; the real approval-step resolution happens again in `respondAsTarget`'s accept path, since the requester's org-unit membership (or the workflow itself) may have changed between request and response. The new state and the approval step are saved in one transaction, so if that later resolution fails the swap is still `pending_target`: the target can retry their acceptance once the underlying issue (e.g. a missing org-unit manager) is fixed.

**Who can take whose shift.** Each person must be free on the day of the shift they would take and hold every skill it requires, at the level it asks of everyone, as for a manual assignment (`AssignmentValidator.canTake`). The candidate list leaves out exchanges that fail this, claiming an offer refuses them, and approval checks again, together with the working-time limits, since a shift or a person may have changed in between.

**Open shift board.** A targeted swap requires already knowing who to ask; `shift_swap_offers` adds a discovery layer on top of the same machinery, not a second approval path. `ShiftSwapService.createOpenOffer` posts one of the caller's own live (`pending`/`confirmed`), not-yet-past assignments as `open`, refusing a second concurrent open offer on the same assignment. `listOpenOffers` scopes the board to the org units the caller may see — the same scope `SwapCandidateService` uses for its own candidate search — enriched with the offered shift's details for display; `mine=1` shows the caller's own posted offers instead of excluding them. The board leaves out an offer the caller cannot take, by the check the approval of the swap goes through (`findUnplaceable`): absent at that time, without a required skill, or left with an overlap or beyond a working-time limit whichever of their own shifts they give back. A claim uses the same units, dates and published schedules, so an offer the board does not show the caller answers `404`. Claiming (`claimOpenOffer`) pairs the offer with one of the claimer's own assignments and inserts the resulting `shift_swap_requests` row directly at `pending`, skipping `pending_target`: offering a specific assignment back *is* the claimer's consent, so unlike the targeted flow there is no separate accept step. The offer owner is the row's `requesterUserId` and the approval workflow is resolved from their org unit, matching `create()`'s convention that the requester is whoever's ask a swap traces back to. The swap request, the claimed offer and the approval step are saved in one transaction that locks the offer first: two people racing to claim the same offer cannot both succeed, and if no approver can be found the offer stays `open`.

**Taking an open shift.** Shifts that are short of people need no swap. `OpenShiftService.listFor` returns the coming shifts, up to 60 days ahead, of published schedules in the caller's own departments that have fewer people than `min_staff`, without those `findUnplaceable` refuses them, the check of a planner's assignment. A shift they were taken off is offered again; one they completed is not. It checks the first 50 and says so in `truncated`. `take` goes through `AssignmentService.createAssignment`, so every rule that binds a planner applies, and the assignment is confirmed at once: taking a shift is the consent. No approval follows; the department's manager gets an `assignment.taken` notice. The check that the shift is still published and needs people, the confirmed assignment and the notice share one transaction that holds the shift and its schedule, so of two people after the last place one gets a 409, and so does whoever takes a shift while its schedule is archived. People on loan to a department are not offered its shifts.

---

## 10. Audit trail

Every sensitive mutation writes an `audit_logs` row via `AuditLogService.write(input)`.

Audited actions:

| Area | Actions |
|---|---|
| Accounts | `user.create`, `.update`, `.password_link`, `.delete`, `.export`, `.erase`, `.import`, `retention.delete`, `auth.password_changed`, `auth.password_reset_requested` (without the address), `auth.password_reset_completed` |
| Contracts and leave | `contract_assignment.create`, `.update`, `.delete`, `leave_entitlement.set`, `public_holiday.create`, `.delete` |
| Access | `role.grant`, `role.revoke`, `delegation.grant`, `delegation.revoke`, `responsibility_rule.create`, `.update`, `.delete` |
| Organization | `org_unit.create`, `.update`, `.delete`, `.member_add`, `.member_remove`, `.primary_set`, `module.toggle` |
| Policies | `policy.create`, `.update`, `.delete`, `.preset_applied`, `policy_exception.create`, `.approve`, `.reject`, `.cancel` |
| Schedules | `schedule.create`, `.update`, `.delete`, `.duplicate`, `.generate`, `.replan_propose`, `.replan_apply`, `.replan_reject`, `.publish`, `.archive`, `.commitment_broken` |
| Shifts | `shift.create`, `.update`, `.delete`, `.import`, `.created_from_template`, `shift_template.create`, `.update`, `.delete` (which deactivates it) |
| Assignments | `assignment.create`, `.update`, `.delete`, `.confirm`, `.decline`, `.cancel`, `.complete` |
| Requests | `time_off.create`, `.record`, `.approve`, `.reject`, `.cancel`, `loan.create`, `.approve`, `.reject`, `.cancel`, `shift_swap.create`, `.accept_by_target`, `.decline_by_target`, `.approve`, `.decline`, `.cancel`, `.offer_create`, `.offer_claim`, `.offer_cancel`, `unavailability.declare`, `.remove` |
| Attendance | `attendance.add`, `.clock_in`, `.clock_in_rejected_geofence`, `.clock_out`, `.approve`, `.reject`, `.correct`, `.period_close`, `.period_reopen` |
| Exports | `export` |

An import writes one entry with its totals (`user.import`, `shift.import`), not one per row.

`before_snapshot` and `after_snapshot` (JSON) hold what changed, where the action has a state to compare.

`GET /audit-logs` supports filtering by `userId`, `onBehalfOfUserId`, `action`, `entityType`, `entityId`, `fromDate`, `toDate`, `requestId`, `limit`, `offset`. Both dates are included. No `DELETE` endpoint exists.

`GET /audit-logs/export` returns every matching entry (same filters, no `limit`/`offset` paging). Supported formats: `?format=csv` (returns `text/csv` with `Content-Disposition: attachment`) and `?format=json` (default). Requires `audit.read` permission.

The export is capped at **100,000 entries**. Beyond that it returns `400` and asks you to narrow the range rather than returning a partial file: an audit export is a compliance artefact, so a truncated one that looks complete would be worse than an error. Use `fromDate`/`toDate` to scope the export to a period.

**Person history — `GET /org/history{/:userId}?asOf=YYYY-MM-DD`** (`PersonHistoryService`): an "as of a past date, what was true" projection for one person — roles held, org units belonged to (with which was primary), and org units headed — reconstructed entirely from `audit_logs` rather than a dedicated temporal schema, since every fact involved already produces a row when it changes. Roles and membership replay forward from empty (every grant/join is INSERT-shaped, so every one that has ever existed produced an event); headship anchors on the CURRENT `org_units.manager_user_id` and walks backward through that unit's own `org_unit.update` history, because a headship set at unit *creation* (not audited) would otherwise be invisible to a forward replay. `asOf` is whole-day granularity — treated as through the end of that calendar day. Same visibility rule as `/org/authority/{userId}`: your own history needs only authentication, someone else's requires `org_unit.read`. Org-unit membership events key `entity_id` on the org unit, not the subject — the subject id lives in the JSON payload, so that one query is an unindexed-but-bounded scan (see the service's own header for the sizing call and the documented next step, a generated column, if it stops being fine). A fact written before auditing existed has no audit row and cannot appear in a past snapshot — the same limitation `/roles/users/{userId}/timeline`'s `hasHistory` flag documents for the current-state view.

### Personal data requests

`PersonalDataService` answers a person who asks for their data or for its erasure. Both actions are in **Admin → User accounts**, require `privacy.manage`, follow the anti-escalation rule of §5 and are audited.

**Export** — `GET /users/:id/export` downloads one JSON file: the account, custom fields, preferences, departments, org units, roles, skills, contracts, assignments, on-call duties, attendance, the hours of closed periods, time off, swaps, loans, policy exceptions, rule violations, notifications, sign-in providers, devices, calendar feeds, the actions the person took, and today's `PersonHistoryService` snapshot. Password hashes, tokens and second-factor secrets are left out. So are the descriptions and snapshots of the audit trail, which can name other people.

**Erasure** — `POST /users/:id/erase` cannot be undone and takes the full name of the person as confirmation. It is refused on one's own account (`400`), on the last active holder of the Administrator role (`409`) and on an account already erased (`409`). In one transaction it:

- replaces the name with `Erased person <id>` and the address with `erased-<id>@erased.invalid`, clears the phone, employee ID, position and password, deactivates the account and sets `users.erased_at`;
- deletes sessions, sign-in methods, roles, skills, custom fields, preferences, pairings, notifications, queued and sent emails, devices and calendar feeds, and ends the delegations;
- cancels the open assignments on shifts that have not started and frees the on-call periods ahead, as a deactivation does; the notice about those periods leaves out the name;
- clears the free text (notes, reasons, review notes) of the person's assignments, attendance, time off, swaps, loans and policy exceptions.

Other assignments, attendance times, absences, approvals, contracts, unit memberships and the hourly rate stay, because rosters, closed periods and past costs are built on them. An erased account cannot be changed or reactivated. What stays with the name: the audit trail, which the database refuses to change, what other people wrote in their own records, notifications sent to others (a retention period removes those) and backups until they expire.

**Retention** — `RetentionWorker` checks every hour on every replica and deletes records older than the period set for their type in **Settings → System** (`privacy.*` settings, in months). Every period is `0` by default, which keeps the records, so an upgrade deletes no records. The same run always deletes expired refresh tokens (§5).

| Setting | Deletes |
|---|---|
| `privacy.notifications_months` | notifications, and emails, push messages and webhook deliveries that were sent or failed |
| `privacy.attendance_months` | approved and rejected attendance records, by clock-in, only on days in an attendance period closed for the person, so hours nobody has closed are never deleted; the hours of the period stay |
| `privacy.time_off_months` | decided or cancelled requests that ended before this year, by last day, with their approvals and the absence they created |

The audit trail has no period: its rows are immutable (`trg_audit_logs_no_delete`).

---

## 10a. Observability and operations

The backend exposes both halves of observability; a self-hosted stack to consume
them ships as an opt-in Docker Compose profile.

### Metrics

`GET /metrics` renders Prometheus metrics (`backend/src/observability/metrics.ts`):

- default process metrics (event loop, memory, GC);
- `http_request_duration_seconds` — request-duration histogram labelled by
  `method` / `route` / `status_code`. The label is the matched **route pattern**
  (e.g. `/api/v1/schedules/:id`), never the concrete path, so ids can't explode
  label cardinality. The `_count` series doubles as the request/error counter;
- `db_pool_connections` — a gauge of the mysql2 pool by state
  (`total`/`free`/`in_use`/`queued`), sampled at scrape time;
- `optimization_queue_depth` — optimization jobs waiting in the BullMQ queue;
- `redis_connected` (1/0) and `redis_reconnect_attempts_total` — the shared
  Redis connection's state, and how often it has tried to come back. The
  connection (and BullMQ's) reconnects for as long as Redis is away, with
  exponential backoff capped at 10 s and jitter so replicas do not reconnect
  in lockstep; it used to stop for good after ten attempts (~11 s), leaving
  caches, SSE fan-out, the shared limiter and the queue degraded until a
  restart (#969);
- `optimization_withheld_assignments_total{rule}` — generated assignments the check before persisting withheld, by the rule broken (#963). Labelled by rule only, never by id. One now and then is someone booked while the solver ran; a steady rate is a disagreement between the engines or the problem builder and the check, and worth chasing.
- `approval_escalations_total` and `approval_escalation_last_run_timestamp_seconds` — overdue steps the escalation worker handed over, and when it last completed a run on this replica.

`/metrics` is mounted **outside** `/api` (a scraper is not a JWT user) and guarded
by a static bearer token: set `METRICS_TOKEN` and scrapers must send
`Authorization: Bearer <token>`. When unset, the endpoint is open — only
appropriate for local dev or when `/metrics` is not reachable from outside the
internal network (as in the bundled `ops` profile).

### Tracing

OpenTelemetry (`backend/src/observability/tracing.ts`) adds distributed traces
with HTTP/Express/mysql2 auto-instrumentation. It is **off by default** and
starts only when `OTEL_ENABLED=true` or `OTEL_EXPORTER_OTLP_ENDPOINT` is set;
`otel-bootstrap.ts` is imported first in `index.ts` so instrumentation patches
the libraries before they load. Every span carries `request.id`, matching the
`X-Request-Id` header and the logs — so an operator can pivot from a log line or
a response header to the exact trace and back.

### The `ops` compose profile

```bash
docker compose --profile ops up -d
```

Starts Prometheus, Grafana, Loki and Promtail (config under `ops/`), all on the
internal network with only Grafana published, and on the host's loopback
interface only (`127.0.0.1:GRAFANA_PORT`, default `3002`; login `admin` /
`GRAFANA_ADMIN_PASSWORD`). From another machine, tunnel to it
(`ssh -L 3002:127.0.0.1:3002 <host>`) rather than publishing the login page.

`GRAFANA_ADMIN_PASSWORD` has no default: Compose refuses to start **any**
service from `docker-compose.yml` without it, profile or not, because Compose
interpolates every service before it filters by profile. Grafana can read every
log line through Loki, so the former `admin/admin` fallback was a credential
for the whole log stream. Grafana applies the variable only when it first
initialises its `grafana_data` volume; to rotate it later, run
`docker compose exec grafana grafana cli admin reset-admin-password <new>`.

The `dev` profile's phpMyAdmin follows the same rules: loopback only
(`127.0.0.1:PHPMYADMIN_PORT`, default `8080`) and no auto-login — it shows its
login form and you sign in with a MySQL account, instead of every visitor being
logged in as the application's database user.

- **Prometheus** scrapes `backend:3001/metrics` every 15s and loads the alert
  rules in `ops/prometheus/alerts.yml` (high 5xx rate, high p95 latency, DB pool
  near exhaustion, optimization-queue backlog, backend down).
- **Grafana** is pre-provisioned with the Prometheus and Loki datasources and a
  base "Service health" dashboard (request rate by status, 5xx ratio, p95
  latency, DB pool, queue depth).
- **Loki** stores logs; **Promtail** tails the backend's Winston log file from
  the shared `backend_logs` volume and ships it to Loki, so logs are queryable in
  Grafana alongside the metrics.

The backend also writes its log to the console, one JSON object per line, so
`docker compose logs backend` works without this profile.

The bundled profile leaves `METRICS_TOKEN` unset and relies on network isolation.
To require a token, set `METRICS_TOKEN` and add a matching `authorization` block
to `ops/prometheus/prometheus.yml`.

### Backups and restore

Logical `mysqldump` backups run from a sidecar; the scripts live in `ops/backup/`.

Start the scheduled backup sidecar (also included in the `ops` profile):

```bash
docker compose --profile backup up -d
```

It writes a consistent (`--single-transaction`), gzipped, timestamped dump to the
host directory `BACKUP_HOST_DIR` (default `./backups`, gitignored) every
`BACKUP_INTERVAL_SECONDS` (default daily) and prunes dumps older than
`BACKUP_RETENTION_DAYS` (default 14).

The backups are deliberately **not** a named volume. A named volume belongs to
the compose project, so the `docker compose down -v` that deletes `mysql_data`
used to delete the backups in the same command. A host directory survives
`down -v`; for backups that also survive the machine, point `BACKUP_HOST_DIR` at
another disk or a mount that is synced off-host. The same incident shaped the
demo: `scripts/demo.sh` runs as its own compose project (`staffscheduler-demo`),
so `demo.sh down` can delete only the demo's volumes.
`scripts/stack-scripts.test.mjs` runs it against a recording `docker` stub to pin
this.

A dump is kept only once it is proven complete. Each run writes to a
`*.sql.gz.tmp` file under `pipefail`, so a `mysqldump` that dies mid-stream fails
the run instead of being hidden behind gzip's success; the file must then end in
mysqldump's own `-- Dump completed` trailer, which only a finished dump writes;
only then is it renamed to its final `*.sql.gz` name, and **only after that** are
old dumps pruned. A failed run therefore leaves no file behind and deletes
nothing, and `restore.sh --latest` (which matches `*.sql.gz` only) can never pick
a partial dump. `restore.sh` applies the same check before it touches the
database — a corrupt or truncated archive is refused while the target is still
intact — and fails if the replay itself fails. Watch the sidecar's log for
`[backup] run failed`: the loop keeps its schedule after a failure, so a run of
failures is visible only there and in the age of the newest dump.

**Restore runbook** (recovering into the running stack):

1. Identify the dump to restore (newest is `--latest`):
   ```bash
   docker compose exec backup ls -1t /backups
   ```
2. Stop the backend so nothing writes mid-restore:
   ```bash
   docker compose stop backend
   ```
3. Restore (the script recreates the database if needed):
   ```bash
   docker compose exec backup /scripts/restore.sh --latest
   # or a specific file:
   docker compose exec backup /scripts/restore.sh /backups/staff_scheduler_YYYYMMDDTHHMMSSZ.sql.gz
   ```
4. Bring the backend back up and verify:
   ```bash
   docker compose start backend
   curl -fsS http://localhost:3001/api/v1/health
   ```

To validate a backup **without** touching production data, restore one of the
dumps listed in step 1 into a scratch database. Name the file: `--latest` looks
for dumps of the database it restores into. Connect as root, because the
application user has no rights on any other database:

```bash
docker compose exec -e DB_NAME=restore_check -e DB_USER=root -e DB_PASSWORD=<MYSQL_ROOT_PASSWORD> \
  backup /scripts/restore.sh /backups/staff_scheduler_YYYYMMDDTHHMMSSZ.sql.gz
```

Drop `restore_check` when done.

**Upgrades are tested with data.** On a pull request that changes a migration,
the same workflow fills a database with the demo data of the base branch, applies
the new migrations on top, and fails if people, schedules, shifts, assignments,
requests, attendance or contracts lose a row.

**Restores are tested, not assumed.** The `.github/workflows/backup-restore.yml`
job runs weekly (and whenever the backup scripts or migrations change): it applies
the migrations, seeds a marker row, runs the real `backup.sh`, DROPs the database,
runs the real `restore.sh --latest`, and asserts the marker survived the
round-trip. A broken restore path is therefore a red CI check, not a discovery
made during an incident. That job connects as root. `scripts/smoke-deploy.sh`, on
every pull request, does the same round-trip on the Compose stack as the
application user, whose privileges are the ones a real restore has. The failure
paths, which a healthy server never produces, are covered by `scripts/backup-scripts.test.mjs` (part of
`npm run test:scripts`): both scripts run against stub `mysqldump`/`mysql`
clients that die mid-dump, truncate silently, or reject the replay.

### Deployment hardening and scaling

The production compose file (`docker-compose.yml`) is hardened relative to the dev
override:

- **MySQL is not published to the host.** It listens only on the internal compose
  network; the backend and the migration runner reach it by service name. Local
  tooling gets a host port back through the dev override, and production admin
  access goes through the `dev`-profile phpMyAdmin or a temporary, explicit port
  forward — the database is never exposed to the host by default.
- **Migrations run as the application user**, not root. They create triggers, which
  MySQL refuses to a user without `SUPER` while the binary log is on, so
  `mysql/conf.d/custom.cnf` sets `log_bin_trust_function_creators`. The server
  holds only this application's database, whose user owns every trigger in it. A
  separate migration account was rejected: a second credential to manage, holding
  a server-wide privilege.
- **`caching_sha2_password`.** MySQL uses its 8.x default authentication plugin;
  the legacy `mysql_native_password` (disabled by default in 8.4, removed in
  MySQL 9) is not used. Both the backend driver (`mysql2`) and the migration
  runner (`dbmate`/go-sql-driver) authenticate with it over the internal network.
- **One pinned MySQL release everywhere.** The deployment, its backup sidecar,
  the verification stack and every CI service run the same exact 8.4 LTS tag
  (8.0 reached end of life in April 2026). A floating tag in CI meant the
  migrations, the integration suite and the backup round-trip were proven on
  whatever the registry served that day rather than on what is deployed;
  `scripts/mysql-version.test.mjs` fails if any file names a different tag. To
  upgrade, change every occurrence in one pull request and let CI run the
  migration round-trip, integration suite and backup-restore job on it. The 9.x
  innovation line was rejected: each release is supported only until the next.

### HTTPS

The stack listens on plain HTTP and does not redirect. TLS ends at a proxy you
run in front of the frontend, which holds the certificate and redirects HTTP to
HTTPS. HTTPS is required for anyone but the host itself: the session cookies are
`Secure` in production, and browsers make an exception only for `localhost`.

With [Caddy](https://caddyserver.com/) on the same host, which obtains the
certificate and does the redirect on its own:

```text
app.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

and in `.env`:

```env
FRONTEND_PORT=127.0.0.1:3000          # reachable only through the TLS proxy
CORS_ORIGIN=https://app.example.com
TRUST_PROXY_HOPS=2                    # the TLS proxy and the frontend's nginx
```

Another proxy must set `X-Forwarded-For`. Links in emails and the callback address
of single sign-on use the first `CORS_ORIGIN` entry, not the address of the
request, so that entry must be the address people open.

The backend used to redirect any request marked `X-Forwarded-Proto: http`. Both
nginx configurations overwrote that header with their own `http`, so in
production every API call was redirected, with or without TLS in front (#924).
The backend cannot tell whether a deployment has TLS at all, so the redirect
belongs to the proxy that does.

### Time zone

`TZ` in the root `.env` is the time zone of the organization, by its IANA name
(`Europe/Rome`). MySQL, the backend and the seed all run in it. Without it, or
with a name that does not exist, they run in UTC and report no error. To check:

```bash
docker compose exec mysql date
docker compose exec backend node -p "new Date().toString()"
```

Shifts are stored as clock times and punches as moments. A calendar day, such as
the date of a shift, is a `YYYY-MM-DD` string from the database to the API, so no
time zone can move it. The day of a punch,
late arrivals and "today" come from reading both in this zone, so set it before
the first use.

To change it later, edit `.env` and run `docker compose up --detach`. Shifts keep
their clock times, so an 08:00 shift is still at 08:00, in the new zone. Punches
keep their moment, so their clock time moves, and reports on past periods can
change. Open sessions can expire earlier or later by the difference between the
two zones.

When summer time ends, one hour repeats. The database driver reads and writes
clock times, so a punch within that hour can be off by one hour.

A read replica must run in the same zone.

### Hardware-aware defaults

`DB_POOL_LIMIT`, `DB_QUEUE_LIMIT`, `DB_REPLICA_POOL_LIMIT`, and the simulation
harness's actor `--concurrency` were previously fixed constants — the same
numbers on a Raspberry Pi as on a datacenter Xeon, under-using large hardware
and over-committing small hardware. `backend/src/config/hardware.ts` derives
each from `os.availableParallelism()` (not `os.cpus().length`, which reports a
container's host core count rather than its cgroup quota) instead, bounded to
a floor/ceiling band so a tiny box still gets a workable minimum and a huge one
doesn't turn the pool/actor count itself into the next bottleneck:

| Setting | Derivation | Band |
|---|---|---|
| `DB_POOL_LIMIT` | 4 × detected cores | [5, 60] |
| `DB_QUEUE_LIMIT` | `DB_POOL_LIMIT` × 100/30 | — |
| `DB_REPLICA_POOL_LIMIT` | same as `DB_POOL_LIMIT` unless set separately | [5, 60] |
| simulation `--concurrency` | 3 × detected cores | [4, 48] |

An explicit env var (or CLI flag, for the simulation harness) always wins —
these are defaults for whoever has not tuned their own deployment, not a
ceiling on what can be configured. `docker-compose.yml` sets `DB_POOL_LIMIT` to 30
and `DB_QUEUE_LIMIT` to 100 unless `.env` says otherwise, so under Compose the
derived values of these two are not used.

### Replicas and zero-downtime rolling deploys

Externalising all shared state to Redis (JTI blacklist, auth-context cache,
module flags, SSE fan-out) removed the implicit "exactly one backend instance"
constraint: replicas are interchangeable, so one can be replaced while the others
serve traffic. The default compose file runs a single backend; the
`docker-compose.scale.yml` overlay adds the deployment side.

```bash
# Run N replicas behind an nginx load balancer (which owns the API host port)
docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d --scale backend=2
```

Each replica opens up to `DB_POOL_LIMIT` connections (30 in compose), so keep
`DB_POOL_LIMIT` times the replicas under MySQL's `max_connections`, 151 by
default. How much a second replica adds is in `backend/benchmarks/performance.md`.

**`TRUST_PROXY_HOPS` is `1` in both compose layouts.** Express does not
trust `X-Forwarded-For`/`X-Forwarded-Proto` by default, so without it every
request's `req.ip` resolves to the proxy's own address rather than the
real client — collapsing IP-keyed rate limiting (including the login
brute-force limiter) into one shared bucket across every caller, and making
audit-log IPs useless. Compose forwards `${TRUST_PROXY_HOPS:-1}` to the backend
because every network request crosses exactly one nginx: the frontend's `/api`
proxy, or `backend-lb` under this overlay (the two are siblings, not chained, so
the overlay stays at one). Raise it by one for each further proxy chained in
front, e.g. `2` behind a TLS terminator in front of the frontend. For the same
reason both layouts publish the API port on `127.0.0.1` only: a client that
reached it directly could write its own `X-Forwarded-For` and pick the address
it is limited under. Clients on the network use the frontend's port. The backend's built-in default stays `0`, for
a process run with no proxy in front (`npm run dev`), where trusting a hop
would let any client spoof its IP.
`scripts/compose-config.test.mjs` asserts both, on the configuration Compose
actually resolves.

The overlay clears the backend's published port (several replicas cannot share
one host port) and puts `backend-lb` (nginx, `ops/nginx/backend-lb.conf`) in
front. Both that load balancer and the frontend's own `/api` proxy resolve the
`backend` hostname **through Docker's DNS with a short TTL, via a variable
`proxy_pass`** — nginx resolves a literal `proxy_pass` hostname only once at
startup, which would pin every request to a single replica and break when that
replica is replaced. Both also disable proxy buffering and raise the read timeout
so the SSE stream (`/events`) works through them. On SIGTERM a replica ends
its streams, and the browsers reconnect to another one.

Rolling deploy:

```bash
ops/deploy/rolling-deploy.sh 2      # replica count (default 2)
```

Compose has no native per-replica rolling update, so the script starts the new
replicas beside the old ones and retires the old ones **by id**:

1. build the new image, record the ids of the replicas running now and run the
   `migrate` service. A failed migration ends the deploy here, with the old
   replicas still serving;
2. `up --no-recreate --scale backend=<old + N>`: the old replicas are left
   untouched and only the added ones start, on the new image;
3. wait until every **new** replica's own healthcheck reports `healthy` (an
   unhealthy or exited one aborts the deploy and removes the new replicas, so
   the old ones keep serving as before);
4. wait `DRAIN_SECONDS` (default 15, longer than the 10 s resolver TTL of the
   frontend proxy and the 5 s of `backend-lb`) so both proxies route to the new
   replicas;
5. `docker stop` the recorded old ids — SIGTERM makes each stop accepting while
   its in-flight requests complete, and a refused connection is one nginx
   retries on another replica, POSTs included, because nothing was sent — then
   remove them;
6. wait `DRAIN_SECONDS` again, so the proxies forget the old addresses.

The old replicas keep serving on the migrated schema until step 5, so every
migration must work with the version that is already running. Add a column or a
table in one release; drop or rename what the old code reads in a later one, once
no replica uses it. A migration that cannot do this needs a stop of the backend
instead of a rolling deploy; `20261224000000` is one (see "Upgrading to one
organization per installation" in section 3), and so are `20261224090000` and
`20261224180000`, because the previous version writes the
`sso_identities.raw_profile` and `employee_field_policies.visible_permission`
they drop.

Throughout, a poller sends a GET (`/health`) and a POST (`/auth/refresh` with
no token, answered 401 without touching the database) every second, and the
script **fails the deploy if a single one was dropped** — no answer, or a 5xx —
so "zero downtime" is verified rather than asserted. The POST matters because
nginx never re-sends a non-idempotent request that already reached a replica:
a GET-only probe cannot see the drop a careless switch causes.

The former scale-up/scale-down version was wrong in four ways (#848): without
`--no-recreate` the scale-up recreated the old replicas too; its wait passed as
soon as the load balancer answered, which the old replicas did, so an unhealthy
new image went unnoticed; the scale-down removed whichever containers Compose
chose, an order Compose does not document; and nothing waited out the proxies'
DNS cache. Both proxies also bound their connect timeout to 2 s, so an address
still cached after its replica is gone costs a quick retry rather than nginx's
60 s default.

The script reads `COMPOSE_FILE`/`COMPOSE_PROJECT_NAME` like Compose itself
(default: the base file plus this overlay), `API_URL` for where clients reach
the API (default the load balancer on `BACKEND_PORT`), and expects to run from
the repository root. The backend's healthcheck probes every 2 s while a
container starts (`start_interval`, Docker Engine 25 or newer), so step 3 takes
seconds rather than the 30 s healthcheck interval. As before, every later `up`
must pass `--scale backend=N`, or Compose scales back to one replica.

Requires Redis (the default): with `REDIS_ENABLED=false` the caches are
process-local and replicas would disagree with each other.

**When Redis is down or hung** the request path does not wait for it (#970).
Every Redis command is bounded (`commandTimeout`, 500 ms), which is what
catches a *frozen* Redis — connected but never answering, a case reconnect
logic cannot see; with it frozen, throughput used to fall from 183.6 to 1.5
requests/s and the health check itself hung. The caches, the rate limiter's
counters and the revocation list take their client through
`getRequestPathRedis()`, which answers "use the in-process fallback" at once
while the connection is down (instead of letting the command sit in ioredis'
offline queue) and for 5 s after a command goes unanswered — so a hung
Redis costs one bounded wait per window rather than one per command of
every request. An error reply does not count: Redis answered. Two writes are
never skipped: revoking a token and dropping a cached permission set still try
Redis, within the same 500 ms, because other replicas would otherwise honour
what was taken away. Fallbacks are counted in `redis_fallback_total{reason}`
(`unavailable`, `bypassed`, `error`). `GET /health` bounds each of its checks
(2 s, in parallel) and reports `services.redis` as `connected`, `degraded`
(connected, but PING did not answer within 1 s) or `disconnected`.

Redis runs with `--maxmemory 256mb --maxmemory-policy noeviction`. BullMQ
requires `noeviction`, and an eviction policy would silently drop token
revocations: `allkeys-*` evicts anything, and `volatile-*` evicts exactly the
revocation keys, which all carry a TTL. At the limit Redis refuses writes
instead; the cache store then falls back to process-local state, so alert on
Redis memory usage (`used_memory` against `maxmemory`) rather than discovering
it as replicas disagreeing.

### MySQL read-replica routing for analytical reads

Distinct from the backend-instance replicas above: this is a **MySQL** read
replica, optional, for offloading the heaviest analytical SELECTs
(`ReportsService`, `CalendarService`'s feed generation, `AuditLogService`'s
listing/export) from the primary. Configured with `DB_REPLICA_HOST` (see
`.env.example`); every other `DB_REPLICA_*` variable falls back to its
primary `DB_*` counterpart when unset, since a replica is normally the same
schema/user under a different host.

**The pool-selection seam** (`config/database.ts`'s `createReadPool`) returns
the exact same pool object passed in — not a second pool pointed at the same
host — when `DB_REPLICA_HOST` is unset, so a single-instance deployment is
genuinely unaffected: no extra connection budget, nothing extra to close on
shutdown, and every read-replica-aware service falls back to querying the
primary through the identical pool instance it always has. `buildApp`'s
`readPool` option threads this pool into `createReportsRouter`,
`createCalendarRouter`, and `createAuditLogsRouter`, each of which pass it to
their service's constructor.

**Split at the service, not the route**: `ReportsService` is entirely
read-only and takes a single pool (the read one). `CalendarService` and
`AuditLogService` take two — a primary `pool` for their few writes (calendar
token create/revoke; the audit log's own `write()`) and a `readPool`
(defaulting to `pool`) for everything else. A replica lags the primary by
design, so routing a write through it would be a correctness bug, not just a
missed optimization — this is why the split is per-method inside the
service, not a blanket "route reads to X" at the transport layer.

`AuditLogService` instances constructed elsewhere in the codebase for
`write()`-only use (every other service's audit trail) are unaffected: they
still take a single `pool` argument, and `readPool` inside that instance
simply defaults to it, unused.

---

## 11. Extension points

### Adding a new route

1. Create `backend/src/routes/myFeature.ts` with `export const createMyFeatureRouter = (pool: Pool): Router => { ... }`.
2. Register in `backend/src/app.ts`, inside `mountRoutes`, under the versioned prefix (`${prefix}/my-feature`), and add the router to `ROUTE_MOUNTS` in `backend/scripts/generate-openapi.ts` so its operations are checked against the spec.
3. Add `requirePermission('my.perm')`, and `requireModule('my_module')` when the route belongs to an optional module, after `authenticate`.

### Adding a new permission

1. Add an `INSERT IGNORE INTO permissions` row in a new migration (`npm run db:migrate:new -- add_<code>_permission`).
2. Assign it to the appropriate role(s) via `role_permissions` seed rows.
3. Reference the code string in your route / middleware.

### Adding a new module

1. Add a row to `modules` in a new migration, with `is_enabled = FALSE`.
2. Apply `requireModule('my_module')` after `authenticate` on every route of the module.
3. Name the module on those operations in `authorizationMatrix.ts`.

---

## 12. Development guidelines

### Prerequisites

| Tool | Minimum version |
|------|----------------|
| Node.js | 22.12 |
| npm | 10 |
| MySQL | 8.0 |
| Python (CP-SAT optimizer; in a virtual environment) | 3.11 |

### Local setup

```bash
git clone https://github.com/lucaosti/StaffScheduler.git
cd StaffScheduler

# One install for the whole monorepo: the repository uses npm workspaces with
# a single root lockfile, so backend, frontend and packages/shared are
# installed (and the shared contract package compiled) in one step.
npm install

# Backend
cp backend/.env.example backend/.env
# Edit backend/.env — set DB_HOST, DB_USER, DB_PASSWORD, DB_NAME, JWT_SECRET

cd backend
npm run db:init          # applies schema migrations (no data)
npm run db:seed:demo     # optional: load realistic demo data
npm run dev              # starts on http://localhost:3001

# Frontend (new terminal)
cd frontend
npm start                # starts on http://localhost:3000, proxies /api/* to 3001
```

Docker alternative:

```bash
./scripts/verify-in-docker.sh serve   # MySQL, Redis, backend and frontend with hot reload and demo data
./scripts/verify-in-docker.sh down    # tear down, volumes included
```

### Language and code style

- Code, comments, commit messages, and all documentation: **English**.
- Issues and pull requests: **English** as well.
- No `@ts-ignore`. No `console.log/error` in backend code — use Winston (`logger`).
- No local type duplicates — import from `backend/src/types/index.ts` or `frontend/src/types/index.ts`.
- No fake async (`setTimeout` simulating an API call).
- No backward-compatibility hacks for removed code.
- Comments only when the **why** is non-obvious.
- A service file growing past roughly 500 lines is a prompt to look for a seam and extract a collaborator; it is a target, not a hard limit.

**Input validation**: Use `validateBody(schema)`, `validateParams(schema)` and `validateQuery(schema)` from `src/middleware/validation.ts` with the Zod schemas of `@staff-scheduler/shared` (re-exported by `src/schemas/`). The `express-validator` library is not used in this codebase and must not be introduced in new code.

### Testing

Each domain has tests at the layer where it lives:

- **Service unit tests** — mocked pool, pure business logic.
- **Route smoke tests** — Supertest + mocked services + mocked auth middleware.
- **Integration tests** — a real MySQL, in a throwaway `staff_scheduler_itest` database (see §16).

The commands CI runs, the coverage thresholds and the rules for writing tests are in [`.github/CONTRIBUTING.md`](./.github/CONTRIBUTING.md#the-local-gate). Coverage gates are enforced in CI.

Run a single suite:
```bash
npx jest src/__tests__/schedule.service.test.ts
```

### Adding a test

Route tests mock `../middleware/auth` with `authenticate`, `requirePermission`, and `requireModule` all set to pass-through. Service tests inject a `jest.fn()` pool. Do not mock the database at the driver level — mock `pool.execute`/`pool.getConnection` on the Pool object.

### Adding a new API endpoint

1. Add the Zod schema to `packages/shared/src/schemas.ts` — the shared package is
   the canonical contract; `backend/src/schemas` re-exports it. Use the field schemas at
   the top of the file (`id`, `count`, `money`, `name`, `note`, `dateString`, `timestamp`),
   which carry the limits of the columns: `schemaColumns.integration.test.ts` fails when a
   body accepts a number or a text its column cannot hold.
2. Add the business logic to an existing service or create a new one in `backend/src/services/`.
   Services throw typed errors from `src/errors`; they never format HTTP responses.
3. Add the route handler in `backend/src/routes/` as a plain `async` function (Express 5
   forwards a rejected handler's promise to `errorHandler` on its own — no wrapper needed),
   using `validateBody`/`validateParams` with the shared schema. Mount new routers in
   `backend/src/app.ts` under `/api/v1` — the legacy `/api` prefix redirects there rather
   than being a second mount (#319).
4. Regenerate the contract: `npm run openapi:generate` (backend) — request bodies in
   `backend/openapi/openapi.json` are **generated** from the Zod schemas and CI fails on
   drift. Only curated prose (summaries, response descriptions) is edited by hand.
   Then regenerate the frontend client: `npm run api:generate` (frontend).
5. Write tests in `backend/src/__tests__/`.
6. Update the relevant section of `DOCUMENTATION.md` in the same PR.

### Adding a new frontend page

1. Create the page component in `frontend/src/pages/`.
2. Put server state in a TanStack Query hook under `frontend/src/hooks/` (queries plus
   mutations that invalidate the relevant key) rather than hand-written loading/error
   state in the component. Service modules call the generated typed client
   (`src/api/client`) where the endpoint exists in the OpenAPI spec.
3. Add it to the table in `frontend/src/routes.ts` with the permission that opens it, and with `module` when
   it belongs to an optional module. The
   router and the sidebar both read that table. Gate each control on the code its
   endpoint requires with `can(user, 'code')` from `src/utils/permissions.ts`.
4. Reuse the contract types: import request/response shapes from
   `@staff-scheduler/shared` or the generated `src/api/schema.ts`. Do not hand-copy
   backend types — the shared package exists precisely so they cannot drift.
5. Wrap async regions in the shared `QueryState` component so loading/error/empty
   states are consistent across pages. A request the server does not answer fails
   at once, also offline, with the translated `common.serverUnreachable`; no page
   handles that case itself. Page tests must import `render` from
   `src/test-utils/renderWithClient` (it provides an isolated QueryClient).

### Database schema changes

All schema changes are dbmate migrations in `backend/db/migrations/`. The migration chain is the single source of truth for the schema — CI applies it from scratch and also verifies the rollback path.

Guidelines:
- One migration per PR-sized schema change, created with `npm run db:migrate:new -- <name>`; never edit a migration that has already been merged.
- Every migration defines both `-- migrate:up` and `-- migrate:down`.
- Add foreign key constraints and indexes for every join column.
- If a migration changes existing data, add a note at the top of the PR describing the manual migration step needed for existing deployments.

### Issue reporting

Open a [GitHub issue](https://github.com/lucaosti/StaffScheduler/issues) with:

- Steps to reproduce (for bugs)
- Expected vs actual behavior
- Backend/frontend version or commit hash
- Relevant logs (redact credentials)

Feature requests are welcome — describe the use case, not just the solution.

---

### Dependency major-version policy

The frontend build tooling is Vite (`vite` + `@vitejs/plugin-react`); the former Create React App toolchain and its unpatchable transitive vulnerabilities were removed during that migration. Remaining major-version gaps are deliberate pins, upgraded only when there is a concrete driver: React 18 (React 19 offers no feature this app needs and would force `@testing-library` / type churn), Jest 29 (aligned with the `ts-jest` 29.x line used in both packages), and Jest's `ts-jest` pairing. ESLint is on v9 with flat config in both packages. Security patches within these majors are applied as they appear.

**Navigation targets are validated whatever the router version.** Two navigations take a target that did not come from the code: the post-login redirect (`Login.tsx`) and a notification's link (`Header.tsx`). Both go through `isInternalPath`, which requires a single leading slash and rejects `//host` and any backslash, because a browser can read either as another host.

**`unzipper` is overridden in the root `package.json`.** `exceljs` 4.4.0, its latest release, asks for a version with a high-severity advisory. Remove the override when `exceljs` moves past it.

## 13. Architectural decisions

| Decision | Rationale |
|---|---|
| A skill in use cannot be deleted, only retired | All three tables referencing a skill do so `ON DELETE CASCADE`, so deleting one would silently strip it from every employee holding it **and every shift requiring it** — and the second half changes what a legal schedule is without anyone having decided to change it. The refusal names the counts and points at deactivation, which keeps existing requirements meaningful and stops the skill being used for anything new. A skill nothing references can still be deleted outright, so a typo does not become permanent. The usage counts travel with every read rather than living behind a statistics call: they are what make the choice informed, and a caller who must ask for them separately will decide without them. Retiring is `PUT` with `isActive: false` rather than a dedicated verb — renaming and retiring are the same kind of act, and a `/deactivate` sitting beside `DELETE` would mean almost the same thing as it. |
| Replaced approval steps move to a workflow row without a change type | An open request must finish on the steps it was filed under, and a decided one must keep the step it was decided at. A version number on `approval_steps` would need the unique key `(workflow_id, step_order)` rebuilt and a filter in every query that reads steps; a refusal while requests are open would let one forgotten request block the administrator. Moved steps leave the live workflow by themselves, the unique keys hold as they are (a unique key allows any number of empty values), and the workflow keeps its id. |
| What was approved or worked cannot be deleted | An assignment, a shift or a draft schedule is deleted only while it is a plan. Once a swap request or an attendance record refers to an assignment, the delete is refused with `409`; a replan that leaves that person out cancels the assignment instead. An org unit is refused while it has sub-units, members, loans or responsibility rules. The foreign keys are `ON DELETE RESTRICT`, so a delete that skips or races the check fails too. Cascading was the alternative: it erased approved swaps with their approvals, dropped loans, and turned sub-units into roots. |
| An approved absence is shown as "not yet recorded" until it is | Approving time off writes the `user_unavailability` row and cancels the assignments it overlaps, in one transaction (§9). That row is what the optimizer and every manual assignment read, so the time-off page shows whether the request has one (`unavailabilityId`): it is the proof that the person is off. Pending requests say nothing about it: "not yet recorded" on an undecided request would read as a problem rather than as the ordinary state of not having been decided. The approver's queue is gated with `enabled` rather than hidden after fetching — a queue nobody may decide is a list of other people's private business. |
| "Today" is the local calendar day, never `toISOString()` | Six pages each wrote their own `new Date().toISOString().slice(0, 10)`, under four different names. That is the **UTC** date: in a positive-offset timezone the hours between local midnight and the offset are still yesterday in UTC, so at 00:30 in Rome it yields the 29th when the calendar says the 30th. Every default date range in the app started a day early during those hours — the kind of defect nobody reports, because it looks like the app simply chose a different default. `todayIso(offsetDays)` and `firstOfMonthIso()` in `utils/format.ts` read local calendar components, the same rule as `DateUtils.toLocalDateString` in the backend. They live beside the formatters because discoverability is what failed: people wrote their own rather than finding one. The same trap has a second half, in the helpers that FORMAT a date rather than produce one. `toLocalDateString` replaces four hand-written copies of `typeof d === 'string' ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10)`, whose second branch is the UTC day — latent, because dates cross the wire as strings and nothing yet constructs the `Date` the types permit. `formatDate` was the live one: `new Date("2026-04-25")` is UTC midnight by specification, so a locale formatter rendering in local time showed **24 April to every user west of Greenwich**, on every screen using the helper. A date-only string is therefore parsed as local midnight; a string carrying a time still names a real instant and is left alone, because which day a timestamp falls on genuinely depends on the reader. Neither defect was visible here or in CI, both being at or east of UTC — which is why the decisive test cases are written to fail in `America/New_York` and the suite was run across five zones. `Timeline.tsx` keeps `toISOString` deliberately and says so: its window is parsed as UTC midnight, so its day ticks must be labelled in the frame the bar geometry is measured in. |
| Report charts sit beside the tables, not instead of them | Each report gets a horizontal single-series bar chart above the table it already had. Horizontal because every label is a person or a department and those names are long — vertical columns would truncate or rotate them, which is the commonest way a chart stops being readable. No charting dependency: a single-series bar is a rectangle whose width is a fraction of the largest value, and a library would bring an axis model and a scale abstraction to do one division. One hue means colour carries no identity, so there is no legend — a box with one swatch restates the heading — and every bar is labelled, so nothing rests on colour. The hue is a sequential blue with a separate step per surface (`#2a78d6` light, `#3987e5` dark), each validated to clear 3:1 against its own surface rather than one colour dimmed by the theme. The fairness chart draws the **mean** as a reference line, because fairness is read as distance from it: a list of hours answers "how many", the line answers "compared with whom". The scale spans the reference as well as the tallest bar, so a mean above every bar stays on the chart instead of being clipped off the end. Empty reports draw no chart at all — an empty frame reads as a load that failed rather than as an absence of data. |
| A two-factor transition drops the cached auth context | `twoFactorEnabled` travels on the authenticated user, and that object is what the opt-in auth-context cache serialises — so with the cache enabled a stale entry would keep telling the client 2FA is off. Enabling would leave the settings page offering to set up what is already on; disabling is worse, since the page would ask for a code from a secret the account no longer has. Both transitions therefore call `invalidateAuthContext`, the same mechanism role changes already use. A refused attempt does not: nothing changed, and dropping a valid entry on every typo would turn a mistyped code into a burst of re-reads. Setup does not either — it stores a secret and leaves the flag false, so the cached user is still accurate. The cache is off by default, which is precisely why this needed a test: nothing in a default-configuration run would notice the omission, and the failure would appear only in the deployments that turned an optimisation on. |
| Two-factor recovery codes require an explicit acknowledgement | `enable` returns them once and they are not fetchable afterwards — that is what makes them a fallback rather than a second copy of the secret. A panel someone can navigate past without noticing is how an account is lost the first time a phone is replaced, so the step does not close until the person says they have kept them. The secret is shown as text alongside the `otpauth://` URI rather than only as a QR image: the URI is what a QR encodes, every authenticator accepts it pasted, and it covers the case a QR cannot — enrolling on the same device you are reading on. Enrolment stays two steps, because doing it in one would lock people out whenever the secret failed to reach their authenticator: setup stores a secret with the account still unprotected, and the page says so. `twoFactorEnabled` was added to the authenticated user for this — the flag, never the secret — because without it the enrolment screen could not tell whether 2FA was already on, which left the whole feature unusable despite every endpoint existing. |
| A field policy is configuration, and never the published contract | Organizations differ on what an employee record must contain, so `employee_field_policies` holds one rule per field: required, editable-by, and a small validation vocabulary. **It is deliberately not a Zod schema.** The shared schemas are the published contract: they generate this API's OpenAPI document and its typed client, so what they say is true for everyone. One customer requiring a phone number is not a fact about the API, and folding it in would publish their rules as the contract and ship them in the generated client. The two therefore run in sequence and mean different things — Zod decides what the API accepts, the policy what THIS organization requires — and a policy refusal carries `FIELD_POLICY_VIOLATION` precisely because it is not a contract violation. **It is enforced where a person is written**, not in a route, so `/employees`, `/users`, the CSV import (each refused row in `error.details`), the vCard import (the card is skipped, with the reason) and the directory fields (`custom:<key>`) all follow it; a rule on a custom field applies when that field is written, since the body that creates an account cannot carry it. The edit permission is asked only for a value that differs from the stored one, because a form sends every field, and whoever lacks it is not asked to fill in or correct that field. An account that SSO creates at the first sign-in is exempt: nobody is there to fill in a field. **The governable fields are an allowlist in code**, which is the decision the whole feature turns on: a policy table able to name any column would let a configuration change — not a deploy, not a review — reach `password_hash` or `totp_secret`. `email`, `firstName` and `lastName` are on the list for validation and the edit rule only; a policy is silently corrected to keep them required rather than refused, because the database and authentication require them and configuration that lies is worse than configuration that cannot express a thing. **Enforcement is write-only**: switching on "phone is required" must never make READING an existing incomplete record fail, or the first time anyone enabled it the whole directory would break — and on an update, a field the body does not mention is not being cleared, so requiring it there would lock the incomplete record out of being fixed. The validation vocabulary is closed (`minLength`, `maxLength`, `min`, `max`, `pattern`, `allowedValues`): an arbitrary-expression evaluator reading from a configuration table is a code-execution surface, and being administrator-writable does not make it less of one. `pattern` is length-capped and compiled at WRITE time, so a broken regex is refused where the person who typed it is still looking rather than silently blocking every write later. Writing a policy needs `settings.manage`, not `employee.manage` — every scheduling manager holds the latter, and deciding what a record must contain is a different act from filling one in — while reading is open to any authenticated caller, since a form must know the rules before someone fills it in or the only way to discover one is to break it. **The OpenAPI guard was found not to guard**: its `ROUTE_MOUNTS` table is hand-maintained and every check iterates it, so a whole new router file was invisible in both directions and generation reported success. `assertEveryRouterIsMounted` now fails on any `src/routes/*.ts` exporting a router factory that is missing from the table, with `openapi.ts` — which serves the document itself — the one recorded exclusion. |
| A field-policy form binds to raw draft strings, and parses only at submit | The admin panel for `employee_field_policies` (Settings → Employee Fields) originally bound each input straight to the `string | null` / `number | null` shape the API uses, normalising on every keystroke — trimming, splitting `allowedValues` on commas. That fights whoever is typing: trimming a trailing space on every change strips the space the instant it's typed, so "We need a number" collapsed to "Weneedanumber" as words ran together, and splitting `allowedValues` on every keystroke dropped a trailing comma the instant it appeared, since it produced one more empty segment `filter(Boolean)` removed. A controlled input's `value` has to be exactly what the last `onChange` reported or the DOM and React disagree about the cursor, and characters vanish — found by a test that typed a sentence with `userEvent.type` rather than setting a value in one call. The form now holds a `Draft` of untouched strings and normalises exactly once, at submit. The panel itself offers only the `governableCoreFields` and `permissionCodes` the read endpoint returns, never a local copy — for the same reason the allowlist is enforced server-side at all: a stale frontend copy would show a field the server refuses, or hide one it accepts, and neither failure announces itself. |
| An aggregate calendar feed resolves its scope on every fetch, never from the URL | A feed URL is a **credential that lives as long as the subscription**, so a scope decided when the link was made would keep publishing a ward after its owner stopped managing one. `GET /calendar/aggregate.ics` therefore carries only filters — departments, roles, people, and a range — and re-reads the token owner's permissions and role scope on each fetch, intersecting them with whatever was asked for. A caller cannot widen their reach through the filters, and the link narrows by itself when their authority does. A scope that resolves to an **empty array returns an empty calendar**, not an unfiltered one: falling through an empty-list check is the classic way a restriction becomes its opposite, and here it would publish the whole organization. It answers to `timeline.read` / `timeline.read_all` rather than a new pair, because it makes the same disclosure the timeline does — when a named colleague is at work — and two rules for one disclosure is how they come to disagree; that resolution now lives in `services/orgScope` and both callers share it, including the part that is easy to get wrong (`read_all` lifts the MEMBERSHIP bound and never the role scope). The range reaches **backward** as well as forward: the per-department feed started at `CURDATE()`, so a subscribed calendar had no memory and could not answer "who was on that Tuesday" once Tuesday had passed. Filters travel as comma-separated id lists validated by the schema, not split in a handler — `"3,abc".split(',').map(Number)` yields `[3, NaN]`, and NaN in a query silently matches nothing, so a filter quietly loses half its terms. The per-person filter is an `EXISTS` rather than a join condition: filtering the joined assignment rows would keep the shift and drop its other assignees, so the event would say "1 on duty" for a shift with four people on it. UIDs are prefixed `agg-` so a client subscribed to both this and a department feed does not treat the two events as one. Absences stay excluded, for the reason the timeline documents. |
| Self-service delegation is a permission code, and revoking never needs one | The service was already built for this and nobody had noticed: the route has never accepted a delegator other than the caller, and `createDelegation` refuses any code the delegator does not currently hold. So `delegation.manage` on that route was never a limit on **what** could be delegated — only on **who** was allowed to delegate at all. `delegation.self` says the same thing with the meaning it should have had, and grants nothing new. It is a permission code rather than a new policy table because the issue asked for "a flag per role or per org unit" and a code is already both: roles are configurable data, so granting it to a role IS the per-role flag, and a role grant carrying `scope_org_unit_id` IS the per-org-unit one — where a separate policy table would be a second authorization mechanism beside the one every other decision uses. `delegation.manage` survives rather than being replaced: a deployment wanting delegation to be an administered act keeps exactly that by granting `manage` and withholding `self`, so the two are alternatives rather than a hierarchy, and no ordinary role receives `self` by default because whether people may hand their authority to a colleague unsupervised is an organizational decision. **Revocation lost its permission gate entirely**, which fixes a real defect: `revokeDelegation` already refuses anyone who is not the delegator — stricter than any code could express — while the `delegation.manage` gate in front of it meant someone who created a delegation and later lost that permission could no longer revoke it, so a delegation they granted outlived their ability to withdraw it. Being able to take back authority you handed out must not depend on a permission you might lose. `PermissionRoute` and the sidebar now accept an array of codes meaning ANY of them, since this is the first route reachable by two that are alternatives. |
| A role timeline shows the events AND the current grants, because neither implies the other | Grants and revocations were already audited — actor, scope, expiry, justification and a `{userId, roleId, scopeOrgUnitId, expiresAt}` snapshot — and simply not consultable. `GET /roles/users/{userId}/timeline` and `GET /roles/{id}/timeline` return both halves together, deliberately: current grants live in `user_roles` and the events live in the audit log, and **neither is derivable from the other**. A grant made before auditing existed, or written by the seed, appears in `user_roles` with no event; a grant that reached its `expires_at` stops applying with no event at all, because nobody revoked it. A view built only from events would state that someone never received a role they demonstrably hold, and would show a lapsed grant as live. So every current grant carries `hasHistory`, and a lapsed one gets a synthesised `expired` entry flagged `derived: true` — inferred rather than recorded, and a reader who wants only what was actually logged can tell them apart. `truncated` says when the cap was hit, so a window is never presented as the whole story. A revocation's payload is in `before_snapshot` and a grant's in `after_snapshot`; reading only one is how half a timeline comes back with a null role. Per user the query uses the `(entity_type, entity_id)` index the audit table already has; per role the id lives inside the JSON snapshot, which no index covers, so that one is a bounded scan over the indexed `action` filter narrowed by `since` — stated in the header rather than left to be discovered, because an unbounded JSON scan over a table that only grows is fine for a year and then is not. What a person held on a past date is a different question, answered by `PersonHistoryService` (`GET /org/history{/:userId}`). |
| The authority over a person is shown by asking the deciders, not by describing them | The model was complete and correctly enforced, and completely invisible: the way to learn who would approve your time off was to file it and watch, and there was no way at all to learn that **nobody** would. `GET /org/authority/:userId?` answers three questions on one screen — who you depend on, who may grant or revoke your roles, and who would decide each step of every kind of request you can file. It resolves nothing itself: the manager chain comes from `OrgUnitService`, the approvers from `ApproverResolutionService`, with the context it builds for a real request, and the role administrators from the holders of `role.manage`. A panel that re-implemented any of that would be a second, unreviewed copy of the authority model whose failure mode is the worst kind — a screen that confidently names the wrong approver. A step that resolves to **nobody** is reported with a null `approver` and rendered as the loudest thing on the page, because an org unit with no manager or a rule pointing at an empty unit means requests of that kind cannot be decided at all, and this is the only place that is visible. Each name carries the scope that produced it: "Anna decides this" invites the question that "because she manages your unit" answers, and when the answer is wrong the scope names the rule to fix. A step whose approver follows from the request (the owner of the policy, the unit that receives a loan) has `dependsOnRequest: true` and is shown as such, not as a fault. Responsibility rules are not listed among the role administrators, because a rule grants no permission. Reading your own profile needs no permission, since knowing who decides your requests is what you need in order to use the system; another person's needs `org_unit.read`, the gate the rest of the tree carries. |
| `process.exit` inside a try/catch always gets an explicit `return` after it | `startServer()`'s DB-connectivity check called `process.exit(1)` on failure with no `return` after it, relying on the process actually dying to stop execution. In production it does; in a test that `jest.spyOn(process, 'exit').mockImplementation(...)` specifically so it can assert the call without killing the runner, it does not — so the fallthrough went on to `buildApp()` and then to `startOutboxWorker(pool)` with the very pool that had just failed its connectivity check, arming a real 30-second `setInterval`. That timer fired long after the triggering test had finished and threw inside an async timer callback in whatever unrelated suite happened to be running under `--runInBand` at that moment — reproduced as `TypeError: pool.getConnection is not a function` inside `OutboxWorker.ts`, crashing the suite with no connection to the actual defect (#394). It reproduced locally and never in CI for a second reason worth its own row: `isEmailConfigured()` gates the worker, `config.notifications.emailEnabled` defaults to **true**, and `config.email.host` always has a fallback — so the real gate is whether `EMAIL_USER`/`EMAIL_PASSWORD` happen to be set, which they commonly are in a developer's local `.env` for manual SMTP testing and never are in CI. `src/__tests__/setup.ts` already had exactly this shape of safety net for Redis (`REDIS_ENABLED` defaulted to `'false'` before `dotenv` can load the `.env` file's value, since dotenv never overwrites an already-set variable) with the same stated reason — a live client's reconnection timer keeping Jest from exiting. Email now gets the identical treatment, so a local `.env`'s SMTP credentials can no longer make a test run non-deterministic depending on whose machine runs it. The guard logic itself moved into `testEnvDefaults.ts`, a module with no side effects beyond the env-var write, specifically so it could be exercised directly — `setup.ts` cannot be re-required mid-test to prove its own guard holds, because it also registers a top-level `beforeEach` and `expect.extend`, and Jest Circus refuses to register a hook once test execution has started ("Hooks cannot be defined inside tests"); `jest.isolateModules` sandboxes the `require` cache, not the shared Circus globals `setup.ts` calls into. Six further cases were added on the strength of an independent review of this fix (grepping every `process.exit` call site in `index.ts` for the same fallthrough shape, and proposing coverage gaps): `startOutboxWorker`'s interval is confirmed `unref`'d under REAL timers — the one property fake timers cannot observe, and the most direct pin on the regression class, since an interval that kept its ref would itself keep a bare process alive; a second `startOutboxWorker` call while one is already running is confirmed to arm nothing new (asserted as "unchanged from the count after the first call" rather than a literal number, because Jest's modern fake timers also count a `setImmediate` Winston's logger schedules internally on `logger.info(...)` even when silent — a real count, just not evidence about this guard, and pinning the assertion to that incidental number would fail on a logging-library upgrade for a reason unrelated to the code under test); a stopped worker is confirmed to restart; and `startServer`'s outer catch (a step succeeding the DB check but failing later) and its happy path both got their first test — before this, every case in the file proved what does NOT happen on a failure branch, and none proved the success path does what it is supposed to. Verifying this fix caused no regression also surfaced a second, unrelated, pre-existing flake (#556): under `jest --coverage` with Jest's default parallel workers (not `--runInBand`), a small fraction of runs fail one arbitrary route suite with a symptom that varies by run. Reproduced independently on a clean `main` checkout via `git worktree`, confirming it predates and is unrelated to this fix; filed separately rather than folded in, to keep this fix scoped to the mechanism it actually diagnosed. |
| The request budget is charged per person, and counted once for the whole deployment | The counters live in the shared cache store, because a store per process would double every limit at two replicas. The key is the signed-in user, or the IP address when there is no valid token; the token is read before `authenticate`, since the limiter also protects the login, and only picks a counter. A budget per organization was tried and removed (#1329): one installation serves one organization, so a single broken client could use up the budget of everyone. When the counter cannot be read the request is let through. The login limiter is keyed by address, because a key on the submitted email would let anyone lock a known account out. |
| The audit gate decides from the report, never from npm's exit code | Both CI jobs ran `npm audit --audit-level=high --omit=dev`, and both failed intermittently with a 400 from `/-/npm/v1/security/audits/quick` — an endpoint the registry is retiring — reporting "Invalid package tree, run npm install to rebuild your package-lock.json". That message was the least likely explanation and the simplest experiment disproved it: re-running the identical job on the identical lockfile passes. npm uses the BULK advisory endpoint and falls back to `quick` when the bulk call fails, so the failure was transport rather than tree. It mattered beyond the annoyance: a security gate that fails for reasons unrelated to security teaches people to re-run it, and once that is the reflex a genuine advisory gets the same treatment. `scripts/audit-dependencies.mjs` asks npm for `--json` and decides locally, because a bare `npm audit` conflates "found a vulnerability" with "could not reach the registry" in one exit code. A parseable report with a high or critical advisory fails the build; a report with nothing at that level passes; **no** report after three attempts with backoff passes with a loud GitHub warning annotation naming what was skipped. That last case is a decision rather than a `|| true`: blocking every merge on an external service's availability is its own failure mode, one nobody can fix from inside the repository, and the realistic response to it is to disable the gate — strictly worse. What is never tolerated is a report that arrives and contains a finding, since no network condition can produce that. npm's own JSON error object parses cleanly and carries no vulnerability metadata, so "parses" is not the test — "carries `metadata.vulnerabilities`" is, and that distinction has its own case in `scripts/audit-dependencies.test.mjs`, run under `node --test` with no framework, because a gate needing the dev dependencies installed to verify itself would be circular. |
| Exports go through one serializer, and every one is audited | Eight datasets are downloadable as CSV — the three reports, employees, shifts, assignments, attendance and time-off — plus the audit log, which was the only export before this and whose inline serializer became the shared one. Two of its three properties were wrong and both failed silently: no UTF-8 BOM, so Excel on Windows read "Müller" as "MÃ¼ller", and no formula guard, so a value beginning `=`, `+`, `-`, `@`, TAB or CR was evaluated by the spreadsheet — and these files carry names, descriptions and justifications a user typed, which makes `=HYPERLINK(...)` in a display name a live link in the manager's workbook. Such a value is now prefixed with a tab and quoted; the characters are kept, because stripping them would be silent data loss. Columns are DECLARED per dataset rather than derived from the row: an export that serialized whatever the service selected would keep publishing every field added later, and "employees" quietly growing a salary column is a disclosure nobody decided to make. `ExportService` is a class rather than a helper because it is where the audit entry is written — an export copies data out of the access-control system entirely, and no later permission change reaches the file — so an unaudited export would have to be written by deliberately not using it; the entry records the filters, since "exported 412 rows" does not answer *which* 412. Each `/export` endpoint calls the same service method as its JSON sibling with the same filters minus pagination, and each route's filter construction — including the org-unit scope and the "pinned to your own records" rules — was extracted into one function the two share, because a second copy of that clause is a second authorization path. **Streaming was asked for and deliberately not built**: every export is bounded by a range or a scope, and streaming would mean giving up the error envelope on a mid-flight failure, since the status line is already sent. Revisit past roughly a hundred thousand rows; the seam is `toCsv`. Every `/export` endpoint also accepts `?format=csv\|xlsx` (default `csv`); `ExportService.send` is the single method for both, so the audit entry, the filename rule and the before/after ordering cannot drift between formats — only the serializer and the two response headers differ. The XLSX writer (`utils/xlsx.ts`) reuses the same declared `CsvColumn` list and the same formula-injection guard as CSV, but writes numbers and dates as their own cell types rather than as text, which is the reason to open the file over the CSV in the first place. |
| A calendar feed is one of several named subscriptions, and is never rotated | `user_calendar_tokens` had `user_id` as its PRIMARY KEY, so a person held exactly one token and obtaining another overwrote the hash — every device already subscribed stopped working, which is the opposite of what a calendar subscription is for. `calendar_tokens` holds many per user, each with a **label**, because revoking the right one requires knowing which is which: "Phone" and "Work laptop" is the difference between cutting off a lost device and cutting off yourself. There is no rotate endpoint any more; rotation *was* the defect. Revoking sets `revoked_at` rather than deleting the row, so someone can see that a feed existed and when it stopped — a row that quietly vanished is indistinguishable from one never created — and it keeps the hash reserved against resurrection. The UNIQUE key stays on the hash alone, not `(user_id, hash)`: a token identifies its owner, so the same hash held by two people is exactly the ambiguity the constraint must prevent. The raw value is shown once, at creation, and the page offers no way to see it again, because only the digest is stored and an offer to redisplay would be claiming otherwise. The confirmation before revoking says the other feeds are unaffected — under the old model this action broke all of them, and anyone who remembers that needs telling. Existing tokens migrate across labelled `Existing subscription`; a migration that dropped them would be the very failure this change fixes. |
| An SSE stream listens for its own `error`, not just `close`/`end` (#556) | `routes/events.ts`'s heartbeat wrote to `res` inside a `try`/`catch` and cleaned up on the request's `close`/`end` events — which covers a graceful disconnect but not every way a long-lived stream ends. Writing to an already-destroyed response does not always throw synchronously; Node can instead emit `'error'` on the stream asynchronously, and an emitted `'error'` with no listener is not a normal rejection — EventEmitter re-throws it as an uncaught exception, on whatever call stack happens to be running when the event fires. On an unref'd 30-second heartbeat interval that stack has nothing to do with the request that armed it, so the crash surfaced as an unrelated, unrepeatable failure in whichever suite happened to be executing at that moment — the "#556" flake: under `jest --coverage` with parallel workers, a small fraction of runs failed one arbitrary route suite with a symptom that varied by run, and always passed in isolation because the interval never got 30 seconds to fire in one file's tests alone. Both `req` and `res` now also listen for `'error'` and route it through the same idempotent `cleanup()`, closing the gap `try`/`catch` cannot: a synchronous throw and an asynchronous `emit('error', ...)` are different failure shapes and need different handlers, not one doing both jobs. The regression pins used a real `EventEmitter`-backed fake response (`res.emit('error', ...)` synchronously invoking the listener) rather than a real socket, since forcing Node's actual write-after-destroy timing is exactly the nondeterminism under test; the real-HTTP-server integration test was also tightened to await `eventBus.unsubscribe` actually firing rather than the client socket's own `close`, since that race — server-side cleanup not yet run when the test tore down its server — is what let the interval outlive its test in the first place. |
| A directory field states its visibility on the row | Custom fields carry `isPublic`, and a field someone fills in without knowing who will read it is how a private note becomes a published one. The badge is on every row rather than inside an edit dialog nobody opens. `PUT /directory/users/:id/fields` requires `isPublic` on every field, so nothing is published by leaving it out, and the form starts from private. The custom fields of an imported vCard are stored as private. Private means that the field is not in the exported vCard: the people who manage the account, those with `user.read` in scope, still read it. The vCard is a plain link rather than a fetch: the endpoint returns a file with a content type, and pulling it through the typed client into a blob only to hand it back to a download achieves nothing an anchor does not, while losing the filename the server sets. |
| Bulk vCard import previews before it writes (#534) | Left out of the directory UI for a while on purpose, because its questions were not UI questions: a duplicate email is **skipped, never updated** — the existing person may carry local edits an external card knows nothing about, and updating silently would discard them without asking; a bad card among two hundred is **skipped and reported with a reason**, not a cause to abandon the other 199; and a card becomes a real **account** (able to sign in), the same thing `POST /users` creates, which is why import stays gated on `user.manage` rather than something weaker. Answering those questions still left the UI question: a bulk write that reports only a total is how someone discovers three months later that forty people were never created. New `POST /directory/import-vcard/preview` runs the exact same decision logic as the real import — including that a second card in the same file with an already-seen email is treated as a duplicate, because that is what actually happens once the first one commits — but writes nothing, so the page can show every row's fate (create / skip + why) before the button that commits to it is even enabled. |
| A manual assignment is checked against the same contract the optimizer already respects (#330) | Found while scoping #330's "preferences vs constraints" review: the compliance check `AssignmentService.createAssignment` runs on every DIRECTLY created assignment never consulted `employment_contracts` at all, only `user_preferences` then `system_settings`. Meanwhile `AutoScheduleService` (the optimizer) already resolved the same three fields from `EmploymentContractService.resolveLimitsForPeriod` first. The two paths could disagree: a manager sets a 20h/week contract limit, the optimizer respects it, and a manually created assignment outside the optimizer was checked only against a stale `user_preferences` value — the contract had no effect on the one enforcement path meant to be unconditional. Fixed by resolving the same contract lookup first in that check, ahead of `user_preferences`/`system_settings`, so both paths now agree. A contract field left `null` (deliberately "not constrained" per that contract, see the row below on blank limits) still falls through to `user_preferences`/`system_settings` rather than being treated as truly unbounded — an existing simplification `AutoScheduleService` already made the same way, so this keeps the two paths consistent with each other rather than fixing one gap by opening a new disagreement. |
| An org unit's audit entry records what it was, not what the request said (#327) | `PUT /org/units/:id` wrote its audit entry from the raw request body as `after`, with no `before` at all — a real gap found while scoping person-history (#327): the body is a partial patch (every field optional), so a request that appoints a new manager and touches nothing else produced an entry saying only `{managerUserId: 42}`, with no record of who held that headship before. An event trail that can't answer "who managed this unit before this change" can't answer the "appointments" question #327 asks about at all. Moved the audit write into `OrgUnitService.update()` itself, the only place that has both the pre-update row and the resolved merged state; `before`/`after` now carry the full resolved shape (name, description, parentId, managerUserId, isActive) either way, not just the touched keys. |
| The frontend no longer keeps its own copy of `ShiftAssignment` | `types/index.ts` declared `Assignment` by hand alongside the shared package's `z.infer<typeof shiftAssignmentSchema>` — the same schema that generates the OpenAPI component and therefore the API's actual response. The two had already drifted: `userId` was optional on the copy and required on the schema, and two fields marked "legacy" (`employeeId`, `role`) corresponded to nothing the API returns. Code reading `assignment.employeeId` compiled and was always `undefined`, so `assignment.userId ?? assignment.employeeId ?? ''` in the schedule grid carried two fallbacks that could never fire. Removing the copy made the compiler find that on its own, which is the point: a hand-written duplicate is only ever compared by a human, so nothing announces the day the API changes and the copy does not. |
| An account is deactivated, never deleted, and the UI says so | `DELETE /users/{id}` sets `is_active = 0`: the row stays, and so does everything hanging off it — assignments worked, decisions made, the audit trail. That is the right behaviour and the wrong verb, so the control reads **Deactivate** and the service function is named `deactivateUserAccount`. The confirmation says how many shifts and on-call periods ahead lose the person (`futureShifts` and `futureOnCallPeriods` of `GET /users/{id}`). A button promising removal would be lying about an account that cannot simply disappear. Deactivated accounts stay in the list, because hiding them makes a disabled account indistinguishable from one that never existed — which is exactly the question someone is asking when they cannot find a colleague. The page also states that it is the ACCOUNT and not the employee record: they share a person and almost nothing else, and conflating them is how a deactivated account keeps appearing in a roster. The create form offers an invitation or an **initial password** (§5). An earlier version of the form sent neither, and every creation was rejected with a 400 — unnoticed because the mutation hook cast its body past the generated contract type and the page test asserted the absence of the field. |
| Retiring a shift template is soft, and the UI says "Retire" | The server marks a template inactive rather than removing it, which is right: shifts already created from it are ordinary shifts with their own rows, and a template is a pattern used at a moment rather than something those shifts belong to. Calling the control "Delete" would promise a reach into past schedules that does not happen — and that nobody should want, since a shift people have already worked cannot be edited by changing the pattern it came from. The page states what becomes of those shifts, because "retire" with no explanation invites the reader to wonder. `deleteShiftTemplate` also now reports a miss instead of returning `true` unconditionally, which had made the route's 404 branch unreachable: deleting a template that does not exist answered "deleted successfully". |
| A blank contract limit means "not constrained", never zero | `null` on a limit means the contract does not bound it and the person falls back to their historical default — a different statement from "zero hours" and from "unknown". The form therefore OMITS an untouched field rather than sending `0`, which would cap someone at nothing, and the table prints "not constrained" rather than a dash or a zero. The same distinction runs through an open-ended assignment, shown as "still in force" rather than as a blank end date: one is a deliberate absence, the other looks like missing data. The page states in its own text that limits are set by managers and never by the person they apply to — these are legally bounded and once lived on `user_preferences`, which is how an employee came to be able to raise their own legal maximums. |
| Being on call is presented as held, not worked | A period is availability, not attendance: the person is reachable, not at work, and the hours are not hours worked, so no working-time limit counts them. The page keeps it in its own shape rather than the shift's, for the same reason the timeline draws it as a separate source — showing it identically would invite exactly the wrong reading. Coverage (`assignedCount` against `minStaff`) is on every row rather than behind a click, because whether the rota is covered is the only question anyone asks of it. The rota itself is gated with `enabled` on `schedule.read`, not fetched and hidden: it is a statement about where named colleagues have to be reachable. The employee picker is fetched only when a manager has a period open — a picker that is not on screen is a request for an answer nobody reads. |
| A swap UI names both sides, and says plainly who decides | A swap changes two people's commitments at once, so every candidate is shown as one sentence naming what the requester takes **and** what the other person takes, before anything is sent — a screen showing only one half is how someone agrees to a shift they did not realise they were taking. The person whose shift is being taken decides first (`POST /shift-swap/:id/respond`, see §9c); only an accepted swap reaches a manager, and only the person the server names as its decider sees Approve and Reject (`pendingApprovalId`, §9b). Each row names both people and the shift each gives, and states whose decision is pending rather than showing buttons that would 403 or an empty cell that looks like a page which failed to load. |
| Swap candidates are their own question, not a widened assignment listing | Proposing a swap needs a colleague's assignment id, and every endpoint that lists other people's assignments is gated on `assignment.manage` — so the feature was reachable only by someone who already knew such an id, which in practice meant not at all. `GET /assignments/{id}/swap-candidates` answers the narrower question instead: the caller must **own** the assignment, and the answer is bounded by the org units they belong to, resolved server-side from membership and narrowed by a scoped role, never accepted from the request. Relaxing `GET /assignments` would have exposed the whole roster to everyone to serve one legitimate case. Excluded: the caller's own, the same shift, shifts already run or beyond a 60-day horizon, and any exchange that would leave either person double-booked — checked through `AssignmentValidator`, not re-derived. The conflict check costs two queries per candidate so it is capped, and `truncated` says when the list is a prefix: a caller told nothing would believe they had seen everything. |
| Assignments have two screens, not one | "My shifts" offers confirm and decline, on a pending assignment only, and the open shifts the person may take for themselves. Assigning anyone else is a planner's act. The planner's half lives on the shift, behind `assignment.manage`, and uses the server's **available-employees** endpoint, which judges the whole department with `findUnplaceable`, the check the assignment itself goes through. People who do not fit are listed last and disabled, with the reason: a name left out would not tell a planner whether the person is absent, unqualified or over their hours. The number of queries does not grow with the department. The refusal messages are relayed verbatim, because a rule can still fire between opening the picker and clicking. |
| The timeline is lanes and bars, not "the schedule drawn" | A view that renders `shifts` on a time axis would have to be rewritten the first time anything else needs the same picture — a hospital wants its operating theatres on a timeline, where the lane is a room and the bar is a procedure, and none of that is a shift. So the model is deliberately smaller than scheduling: a **lane** is something time is booked against, a **bar** is a half-open interval on one lane, and a **scope** is a date range plus the org units the caller may see. Two sources exist rather than one because an abstraction with a single implementation is an indirection that breaks on the second caller; shifts and on-call periods are both already in the schema, genuinely different in shape, and overlap in time — which is itself what a planner wants to see. Operating theatres are **not** implemented: there is no room, procedure or equipment entity to draw, and inventing one would be the opposite mistake. Each source scopes inside its own query, because "which org unit owns this bar" has a different answer for a person and for a room, so a single downstream filter would be wrong the moment a lane stops being an employee. |
| Timeline visibility is its own permission, and its projection is narrow | `timeline.read` shows the caller's own organization units and their subtrees; `timeline.read_all` lifts the **membership** bound — a planner is not limited to the ward they happen to belong to — while the org-unit scope a role carries still binds in both cases, so a manager scoped to one ward never sees another's. Two codes because the scope of a code is NULL — meaning unrestricted — for anyone whose roles carry no org-unit scope, so one code granted to the Employee role would publish the whole organization's movements to everyone in it. The scope is computed from **membership** (`user_org_units`, expanded through the subtree) and intersected with the role scope when there is one, so a scoped role can only narrow it. Someone attached to no unit sees an empty timeline rather than everything — the direction in which a misconfigured membership is visible rather than catastrophic. `schedule.read` is not reused: it governs the schedule as an object of planning, while this governs seeing *people*. The projection is name, activity, start, end and status — never pay, never assignment notes, and **absences do not appear at all**, because showing who is away on the covered days makes leave and sickness deducible. Columns are listed explicitly rather than selected and trimmed, so a column added to `users` later cannot surface here by omission. |
| Permission-based RBAC (no hardcoded roles) | Roles are customer data. Hard-wiring `admin`/`manager`/`employee` prevents multi-tier hierarchies. `user_roles` grants are scoped and time-bound, supporting org-unit subtree access and temporary elevation. |
| JWT in httpOnly cookie + JTI blacklist | The cookie prevents XSS from stealing the token. The `jti` claim in each token enables server-side revocation on logout through a blacklist in the shared cache store: Redis when reachable, so revocation holds across replicas and restarts, with an in-process map as the single-instance fallback. A lookup consults both stores, so a revocation written to memory during a Redis outage is still honoured on that instance after Redis recovers; on other replicas, or after a restart, the token stays valid for the rest of its lifetime (≤ `JWT_EXPIRES_IN`). Failing closed on a Redis error was rejected because it turns every Redis outage into an authentication outage. Redis runs with `--maxmemory-policy noeviction` because an LRU policy would evict revocations and BullMQ jobs under memory pressure (#979). |
| Auth cookie is `SameSite=Strict` | The SPA's HTML shell is public and all authenticated calls are same-site fetches, so Strict costs nothing and closes the residual CSRF window Lax leaves for top-level GET navigations. |
| One MySQL pool per process for the primary | `src/index.ts` reuses the pool owned by the `database` singleton (`config/database.ts`) instead of creating a second one, so the configured `DB_POOL_LIMIT` is the real ceiling against the primary. Only a read replica (`DB_REPLICA_HOST`, §10a) adds a second pool, with its own `DB_REPLICA_POOL_LIMIT`. |
| Working-time limits live on an effective-dated employment contract | A contract is a shared, named bundle of limits (`employment_contracts`) associated with a person over a period (`user_employment_contracts`). Previously they were columns on `user_preferences`: unshareable, so each person's limits were retyped and drifted independently; undated, so moving to part-time overwrote the value and last month's schedule appeared to violate a limit that did not apply then; and incomplete, since the daily cap was not stored at all — the engines invented `max(8, weekly/5)`, a formula appearing in no contract and no documentation as a decision, yet enforced as a hard constraint. A dedicated entity rather than a `policies` scope because `policies` has no validity period, and effective dating is the whole point. A person has at most one contract on any day (`ContractAssignmentService`): a new contract ends the open one on the day before it starts, and any other overlap is refused with the name and the dates of the contract in the way. Nobody new can be put on an inactive contract (`409`); an assignment already on one can stay or be ended, and keeps the limits of that contract in schedules, manual assignments and timesheets. `PUT` and `DELETE /employment-contracts/users/{userId}/{id}` end, correct or remove one assignment; every change is audited with the person's whole history before and after it. When a schedule period spans a contract change the optimizer takes the **most restrictive** limit in force at any point in it: conservative in the direction that matters, since it can under-schedule someone whose limits rose but never produces a schedule breaching a limit that applied while it ran. Per-shift resolution is not implemented: it would make limits vary per shift and reshape the problem format both engines agree on. |
| Equity carries a deviation from the team average, not a raw count | Weekend and night loads were counted per solve, so someone who worked every weekend in March started April level with a colleague who worked none. Carrying raw totals fixes that and creates a worse problem: a person who joined mid-period appears never to have worked a weekend and is chosen for the next ones until they "catch up", which is a penalty for having been hired later. A deviation puts a new joiner at zero — neither owed nor owing. The average is taken over **the candidates of this solve**, not the whole organization, because the comparison that means anything is with the people the solver is choosing between; averaging across departments would compare a ward with an office. Carried values are normalised to be non-negative, which changes nothing the solver optimises (`max − min` is invariant under adding the same constant to every load) and spares both engines a negative lower bound on every load variable. |
| Labour cost is the lowest objective level, never a weight | `hourly_rate` reaches the CP-SAT engine as the last of four lexicographic levels (MEDIUM > DISRUPTION > SOFT > COST, §6): it can only choose between plans already tied on coverage, disruption, preferences and fairness. It was first kept out of the objective entirely, because a cost term makes the solver systematically prefer cheaper staff and pay correlates with seniority, age and tenure — indirect discrimination by a system nobody reads as a pay decision. That objection holds against a **weighted** term, where "all else equal, pick the cheaper" happens often and lands on the same people every time; as a strict tie-breaker below fairness it cannot trade a person's equity for money. A hard budget ceiling stays rejected: under a tight budget coverage collapses and the solver ends up deciding which shifts go unstaffed, a service decision disguised as a technical constraint. The greedy engine does not read cost at all. |
| A schedule continues from ONE chosen predecessor, not from every other schedule | The boundary read used to take every other schedule within ±14 days and filter on the *assignment's* status, never the *schedule's* — so drafts and archived generations counted as though they had happened. A planner comparing candidate generations for a period had all of them read at once: one person appeared to be working several overlapping sets of shifts, their consecutive-days and weekly-hours history at the boundary was inflated by however many existed, and the new month was constrained by work that will never happen, since at most one of them can be published. Now: every other schedule except the same department's drafts — the competing generations — plus the explicitly chosen predecessor whatever its status, since a planner who names a draft means it. The exclusion was first written as "published only" and that was too wide (#963): another department's draft is a second unit planning the same person, not a competing version of this period, and an archived schedule that was ever published is a period that happened; both are counted by ComplianceEngine, which judges the generated schedule afterwards. A same-department archived schedule that was never published is a discarded draft and stays excluded with the drafts. `previous_schedule_id` is a column and not an inferred rule because the inference (latest published schedule for the department ending before this one) is right in the ordinary case and cannot settle the case it exists for; NULL therefore means "resolve the default", not "no predecessor". The candidate list deliberately includes archived schedules — an abandoned generation is precisely what the choice may be between — and flags which one the default would pick, so the UI never re-derives the rule. |
| A replanning proposal stores the whole solved plan, not just the diff | The plan sits between solving and deciding, and the world moves in between. Storing only the diff and re-deriving the rest at apply time means trusting that nothing else moved. Re-solving at approval and requiring the diff to match was rejected: a solver is not required to return the same optimum twice, so an approved diff could legitimately fail to reproduce and the planner would have approved a decision the system then declines to make. Storing the whole set and verifying it against live data means what gets applied is exactly what was approved, or nothing. The verification was first limited to the shifts existing and the people being active, on the grounds that the plan was legal when solved. A proposal can wait for days, and applying one double-booked anyone who had been given other work meanwhile (#987), so it now runs the check every other writer runs (`assertPlaceable`). |
| Replanning proposals live in their own table, not in `approval_workflows` | Approving a replanning diff is precisely what must write the rows, and its payload is unlike any request: hundreds of assignments plus the diff against what people were told, which has to be verified against live data before it can be applied at all. |
| Pairing rules are gated on `employee.manage`, not `employee.read` | Every other staff-record read uses `employee.read`, which the default Employee role holds — so the same gate here would publish, to everyone in the organization, the list of which colleagues must be kept apart. An `apart` rule is an inference about two named people even with no text attached: the fact that someone decided these two must not share a shift is itself the sensitive part. Writes take the same permission rather than `preferences.manage`, because a pairing is an employer-imposed constraint on staff, not something anyone wants. The free-text `reason` is deliberately **not** separately gated: a caller who can already see that two named people must be kept apart infers the substance without the sentence, so hiding the text while showing the rule protects nothing and only makes the record less useful to the next manager. A genuine need-to-know tier would belong in the permission catalogue as its own code, not as a field the API omits on a guess. There is no self-service view for the same reason — an employee asking why they are never scheduled with a colleague is asking a question a manager should answer in person. |
| A mutual `requires` is allowed; `requires` + `apart` on the same pair is not | Two `requires` rows in opposite directions read like a deadlock and are not one: the engines encode `requires` as `a <= b`, so the pair means `a == b` — both people on the shift or neither, which is exactly what a symmetric pairing is and what the migration names two rows as the way to express. What genuinely cannot hold is `requires` and `apart` between the same two people, in either direction: one says A may only work shifts B works, the other that A may never share a shift with B, so A can never be assigned — and neither engine would report why, because each rule is individually satisfiable. Rejected at creation (409) rather than diagnosed at solve time. `apart` is symmetric, so the reverse row is refused as a duplicate the ordered-pair unique key cannot catch. |
| Working-time limits are manager-set, not self-service | `maxHoursPerWeek`, `minHoursPerWeek` and `maxConsecutiveDays` are hard constraints the optimizer enforces, and legally bounded in most jurisdictions — so they are excluded from `PUT /preferences/me`, which is guarded by authentication alone, and settable only through `PUT /preferences/:userId` behind `preferences.manage`. The limits of an employment contract come first; these values apply to a person without one, or where the contract sets none. |
| Overnight shifts are supported; a shift's `date` is its START date | Night shifts are ordinary in every sector this system targets, and the constraint validator, both optimizer engines, the calendar feed and the compliance engine had always handled them — only the request schemas refused, so careful tested logic existed for a shape the API would not accept. The schemas now reject `startTime === endTime` only (a zero-length shift). Because a shift is a DATE plus two TIME columns, everything that reasons about when a shift runs reconstructs the absolute interval first: `DateUtils.shiftBounds` in application code, `SHIFT_HOURS_SQL` / `shiftAbsEnd` in queries. An overnight shift's hours count entirely against the day it begins — a Monday-night shift is a Monday shift, not four hours of each day. |
| Hard cutover (no backward-compat shim) | The 3-role ENUM was the root of every hardcoded check. A migration shim would perpetuate the pattern. The seeded bootstrap roles (Administrator/Manager/Employee) reproduce prior behaviour without any shim. |
| `requireModule` returns 404 | A 401 leaks that the route exists. 404 is the correct response when an entire feature is absent; no information is disclosed. |
| Module state is cached, invalidated by pub/sub and bounded by a TTL | Module state changes infrequently, so a per-request DB lookup for a static flag is wasteful. `setEnabled` publishes an invalidation over Redis so every replica drops its copy at once, and a 30-second TTL bounds the damage if that message is ever missed; without Redis the TTL alone applies. |
| `AuditLogService.write` swallows errors unless told not to | By default an audit write failure does not block a business operation. Creating, editing, deleting, duplicating and importing schedules, shifts and shift templates, the employee import, corrections of attendance and closed periods write the entry in the transaction of the change with `throwOnFailure`: a change without its author would be worse than a refused one, and a swallowed deadlock would leave a transaction MySQL has already rolled back. |
| `WITH RECURSIVE` CTE for org-unit subtrees | Fetches the entire subtree in one query. No N+1. Depth is bounded by the org tree (typically < 10 levels). |
| One evaluation of `auto_approve_for_owner`, applied through the request's own `approve` | The setting used to be read while creating a loan or a policy exception and ignored for time off and shift swaps, although the screen offered it for all of them. Marking the step where it is opened covers every type and every later step with one comparison. The approval then runs the same service method as a decision by hand, so the absence, the swap or the next step follow, and the audit log names the requester. Writing the request as already approved was rejected: it skipped the later steps of the workflow and left no approval record. |
| Deliberate major-version holds: helmet 7, jest 29, dotenv 16 | All are actively maintained with zero known vulnerabilities (`npm audit` gate in CI). Their next majors are API-breaking with no security payoff today; upgrades should be dedicated PRs, not drive-by bumps. Express was migrated to 5 (#318) once its predecessor entered security-only maintenance; ESLint was EOL on v8 and has been migrated to v9 flat config. |
| Approving an employee loan makes the person schedulable in the destination unit, via `departments.org_unit_id` | Approving a loan used to change only the loan row's own status, never who the optimizer or the manual-assignment picker considered. Loans are scoped to `org_units`; scheduling is scoped to `departments`, a separate hierarchy bridged only by the optional `departments.org_unit_id` FK. `AutoScheduleService.generate` (both engines share this candidate pool) and `AssignmentOrchestrator.getAvailableEmployeesForShift` now widen their `user_departments` membership query with an OR against `EmployeeLoanService.listLoansInto()` for the department's bridged org unit and the relevant date range — a `LEFT JOIN` rather than the previous `INNER JOIN`, since a loaned-in person may have no `user_departments` row at all. The generator marks a borrowed person unavailable on the days outside their loans, a rule both engines already respect; before #1196 a loan of one day made them a candidate for the whole schedule. The unavailability and cross-schedule-conflict reads that follow were switched from a fresh `user_departments` subquery to the already-resolved candidate id list, so a loaned-in person's existing commitments are respected exactly like a permanent member's — otherwise they would look free when they were not. A department with no `org_unit_id` bridge degrades to the plain department-only pool, so an installation that never linked the two hierarchies sees no behavior change. `OrgUnitService.listMembersDetailed` separately appends loaned-in staff to the destination unit's roster, flagged `onLoan: true` rather than `isPrimary`, since a manager borrowing someone for two weeks plausibly wants to see them on the roster and real membership is a different, stronger fact than a loan. |
| Multi-tenancy (F13) scaffolding was removed, not completed | `initial_schema.sql` created a `tenants` table and `resolveTenant` validated an `X-Tenant-Id` header against it, but no other table ever gained a `tenant_id` column and no service ever filtered by tenant — the header validated against a real row while isolating nothing, the worst of both states: implied contract, no actual isolation (#294). This deployment is single-tenant. `20260722070317_drop_tenants_scaffolding.sql` drops the table (`resolveTenant` was deleted in the same change); its `migrate:down` recreates the table exactly as `initial_schema.sql` did, so the decision is reversible without editing either migration. `initial_schema.sql` itself is left as originally merged — its "all tenant-scoped tables should carry a `tenant_id` FK" comment is now a historical record of the abandoned plan, not a live contract; migrations are a log, not documentation to keep current. Multi-tenant isolation, if ever needed, is new work from scratch (a real `tenant_id` FK on every scoped table, systematic filtering, isolation tests) rather than a resumption of this scaffolding, which never isolated anything even while present. |
| A JSON column is read through `ValidationUtils.parseJsonColumn`, which falls back and logs rather than throwing | MySQL hands a JSON column back either already-parsed or as a raw string depending on driver version and whether the column is `JSON` or a `TEXT` fallback, so every reader wrote `typeof raw === 'string' ? JSON.parse(raw) : raw` — fourteen times, and **five of them with no guard at all**. A malformed value in one row then raised a bare `SyntaxError` out of a row mapper; that is not an `AppError`, so `errorHandler` rendered it as a 500, and because four of the five sat inside mappers used by list endpoints, **one corrupted row made the whole list unreadable**. The fifth, `GeofenceService.isCallerWithinAllowedGeofence`, is on the attendance clock-in path, where a single malformed polygon would have stopped clock-in for an entire department with a 500 and no indication of the cause. The project had already made this call once — `ValidationUtils.parseStringArray` says so in its own comment — but it only covered arrays of strings, so five separate decisions each omitted the guard. `parseJsonColumn<T>(raw, fallback, context)` accepts both shapes, returns the caller's fallback on corruption, and **logs** the offending value (bounded to 200 characters) so a corrupted row is still discoverable: falling back silently would trade an outage for data that is quietly wrong, which is the harder of the two to diagnose. The caller supplies the fallback because only the caller knows what absence means for its own shape — `{}` for a payload, `[]` for a polygon, `null` for "not configured". The geofence fallback is deliberately an EMPTY polygon, which contains no point: a geofence is a restriction, so an unreadable one must fail closed rather than become a silent hole in the control. `PolicyService.parseValue` deliberately keeps its own handling — it falls back to the raw string, because a policy value may legitimately not be JSON — and the two `WebAuthnProvider` parses of client-supplied payloads keep throwing, since malformed client input deserves a 400 rather than a silent default (#723). |
| `usingConnection` owns the connection release; `withTransaction` owns begin/commit/rollback — but the 45 sites with post-commit work were not forced onto the latter | 23 services each hand-wrote `getConnection` → `try` → `finally { release() }`, 52 times. All 52 were correct, so this was duplication rather than a defect — but it was 52 independent chances to omit the `finally`, and omitting it leaks a pooled connection **on the error path only**: it survives every happy-path test and surfaces later, under load, as pool exhaustion with nothing in the stack naming the culprit. `usingConnection` makes the release structural. The obvious stronger helper — one that also runs the transaction — was measured against the call sites before being adopted and applies cleanly to only 7 of them: in 45, work continues *after* `commit()` inside the same `try` (a post-commit read-back, an audit write, a log line), so handing the boundary to the helper would silently move that work inside the transaction. Splitting each at its commit boundary is 45 individual judgements about what is atomic, in code whose tests mock the connection and mostly do not assert ordering relative to `commit()`. So `withTransaction` exists, `Database.transaction()` delegates to it, and new units of work that genuinely end at the commit use it — while the existing 45 keep begin/commit/rollback visible at the call site, where a reader can see exactly what is atomic (#721). `UserDirectoryService.importFromVcf` keeps the fully explicit form because it uses `continue` inside a loop over vCards, which a callback cannot do. `withTransaction` additionally guards its own rollback: a rollback failing means the *server* is the problem, exactly when the original error is most needed, so the original always propagates and the rollback failure is logged instead of replacing it. |
| Booking a person onto a shift locks the shift, its schedule and then the person, before any read | Every check `createAssignment` makes is "read the current state, then insert" — capacity, overlapping shifts, rest, availability, working-time limits — and such a check is only sound if nobody can insert what it looks for between the read and the commit. The shift row lock (`SELECT … FOR UPDATE`) already serialized bookings onto one shift, so capacity held; nothing serialized bookings of one *person*, so K concurrent requests putting one person on K overlapping shifts each read "no conflict" and all committed — the load harness reproduced it in every round at 8–16 concurrent requests (#829). Now the person's `users` row is locked too, always after the shift, so the order is fixed and two bookings cannot each hold the lock the other waits for. The schedule comes between the two, under a shared lock, because the booking reads its status to decide whether it is pinned (#1260): the full order, and what publishing, archiving and deleting do to keep it, is in the header of `services/placement.ts`. Publishing locks the schedule alone and pins its assignments by id; it used to join `shifts` in that update, which locked them after the schedule and could deadlock with a booking. Retrying alone was rejected there, since every publish during a busy hour would be a race it can lose. All the locks come before the first plain read, because under REPEATABLE READ that read fixes the transaction's snapshot: a capacity `COUNT` taken before the person lock would leave a request that waited on it checking conflicts against a view from before the booking it waited for. A unique constraint was rejected because it can express "not twice on one shift" (which exists) but not "no two overlapping shifts", a relation between rows; a named lock (`GET_LOCK`) because it is held per session rather than per transaction, survives a rollback unless released on every path, and is invisible to InnoDB's deadlock detector; SERIALIZABLE because it turns the reads into shared range locks, so concurrent bookings would deadlock instead of queueing. `POST /assignments/bulk` goes through `createAssignment` per row and takes the same locks. So do the writers that place people without it (#987): the optimizer's draft, a replan being applied, a swap approval and an edit that moves a staffed shift. All of them, `createAssignment` included (#1225), lock their shifts and schedules, then their people (`lockOpenShifts`, `lockPersons`), and only then ask `assertPlaceable` / `findUnplaceable` in `services/placement.ts` whether everyone still fits; a manual booking adds only its policy check. The check takes the whole change at once rather than calling `createAssignment` per row, because a plan is hundreds of rows and its people stay locked meanwhile. The three that carry out a decision refuse it whole with `409 PLACEMENT_REFUSED`; the optimizer withholds the rows that do not fit; a manual booking answers with its own codes (`COMPLIANCE_*`, `CONFLICT`, `NOT_FOUND`). An edit that leaves a shift's date and hours alone does not check the people on it, and one that moves the shift is refused only for what it makes worse (#1224): the check runs before and after the update, and a rule already broken as badly before, by an absence recorded since or a limit lowered since, does not block the edit. |
| A dependency outage costs a log line, never the process | The polling workers ticked with `void processOnce(pool)`: with MySQL down, `pool.getConnection()` rejected before `runPollingBatch` reached its catch, and a rollback failing inside that catch rejected too. Neither had a handler, Node's default for an unhandled rejection is to exit, and every replica polls the same database — one outage, a fleet-wide crash loop (#825). Each tick now catches whatever its poll rejects with, logs the outage once at its start and once when it recovers (not at every tick), backs off exponentially from the poll interval up to a minute, and never starts while the previous tick is still running; the rollback is guarded. Backoff is measured against the existing unref'd interval rather than re-arming a timeout, so start/stop and "a timer never keeps a bare process alive" are unchanged. As a net for any path not yet found, `processSafety.ts` logs an `unhandledRejection` and keeps serving — but leaves `uncaughtException` at Node's default: a rejection is a value that failed after its code ran, while an exception reaching the event loop unwound a stack mid-operation, after which continuing is unsafe. |
| `withTransaction` re-runs a unit of work that lost a lock conflict; membership changes lock the person first | A deadlock (`ER_LOCK_DEADLOCK`, 1213) or lock-wait timeout (1205) is InnoDB resolving contention between two correct transactions, and MySQL's documented remedy is to run the loser again — but it used to reach the client as a 500: concurrent `POST /org/units/{id}/members` failed 61 of 130 placements at concurrency 16 (#964). Two parts. Consistent lock order removes the cycles a service can foresee: `addMember` and `setPrimary` lock the person's `users` row (`SELECT … FOR UPDATE`) before touching `user_org_units`, so all membership changes for one person queue on one lock; the `users` row rather than the membership rows because those may not exist yet, and a lock on absent rows is the gap lock that deadlocked. The primary demotion no longer runs `UPDATE … WHERE user_id = ?` — a range scan whose gap locks (for newcomers, the shared gap at the end of the index) blocked other people's INSERTs — but reads the current primary with a lock-free consistent read (safe under the person lock) and updates it by primary key, which locks that record and no gap. The retry is the backstop for cycles no service can foresee: `withTransaction` re-runs the whole unit of work, up to three attempts with jittered backoff, and a transaction that keeps losing answers `503 SERVICE_UNAVAILABLE` with `Retry-After`. It lives in the helper, once, rather than in each service; retrying only the failed statement was rejected because after a deadlock the transaction is gone. The cost is the helper's contract made explicit: `work` must keep its side effects inside the transaction, since it may run more than once. |
| Three dashboard endpoints were deleted rather than kept as a documented API | `GET /dashboard/activities`, `/upcoming-shifts` and `/departments` had no caller anywhere in the repository — not the SPA, not `mobile/` (which wraps the built frontend and issues no requests of its own), not a script or seed. The only references were their own route definitions, their OpenAPI entries, the auto-generated frontend types nothing imported, and the tests exercising them. `/activities` additionally duplicated `GET /audit-logs`, which is what `dashboardService.getRecentActivity` actually calls for that widget. Keeping them would mean maintaining, testing and specifying ~130 lines of route code plus three spec entries for a surface with no consumer, and every future schema change would have had to keep them working. Removed with their spec entries and tests (#719); the surviving `/stats` and `/attention-items` moved to `DashboardService`, which is what made `routes/dashboard.ts` the last router in the codebase to own raw SQL — it held 10 statements where every other route file holds at most one. |
| Employee loans and employment contracts only began affecting generated schedules once the period stopped being converted with `String().slice(0, 10)` | `AutoScheduleService` converted the schedule period to `YYYY-MM-DD` for its two string-typed lookups with `String(schedule.start_date).slice(0, 10)`. `schedules.start_date` is a `DATE` column and the pool set no `dateStrings` then, so mysql2 materialised it as a JavaScript `Date` — and slicing ten characters off `String(new Date(…))` yields `'Fri May 01'`, which MySQL cannot parse as a date. Both lookups therefore matched nothing, silently: `EmployeeLoanService.listLoanedInUserIds` returned no one, so approving a loan never actually made that person schedulable in the destination department (the exact outcome the `departments.org_unit_id` bridge was built to produce), and `EmploymentContractService.resolveLimitsForPeriod` returned an empty map, so every employee fell back to the `user_preferences` defaults that contracts exist to supersede. Neither failure was visible: both degraded to a plausible schedule built on the wrong limits. Fixed for this service first (#716), then for every reader at the pool, which now returns a `DATE` as the `YYYY-MM-DD` string MySQL sends (#1248). |

---

## 14. Contribution and review process

The process is owned by [`.github/CONTRIBUTING.md`](./.github/CONTRIBUTING.md): issue-first workflow, branch and commit conventions, the pull-request checklist, the local gate, the test layers and the merge strategy. It is not repeated here.

---

## 15. Security policy

**Reporting a vulnerability**: do **not** open a public GitHub issue. Email the maintainer privately at `lucaostinelli@protonmail.com` with a description, reproduction steps, the affected commit SHA and an impact assessment. Expect acknowledgement within 5 business days and a status update within 15 business days.

**Supported versions**: fixes ship on `main`; track the latest commit. No release branches are maintained.

**Scope (in)**: HTTP API, frontend SPA, mobile wrapper, OR-Tools optimizer bridge.

**Scope (out)**: vulnerabilities requiring existing admin credentials; third-party services (MySQL, Redis, Docker, browser).

---

## 16. Testing and verification

The test layers, how they map to CI jobs and the rules for writing tests are in [`.github/CONTRIBUTING.md`](./.github/CONTRIBUTING.md#testing). This section documents the tooling itself.

### End-to-end tests

Playwright smoke tests in `frontend/e2e/`. They exercise the real UI against a running demo stack.

```bash
# Prerequisites: backend + seeded MySQL running
cd frontend
npx playwright install --with-deps chromium   # one-time
npm run test:e2e
```

Environment variables: `E2E_BASE_URL` (default `http://localhost:3000`), `REACT_APP_API_URL` (default `http://localhost:3001/api/v1`), `E2E_SKIP_WEB_SERVER` (reuse an already running dev server), `E2E_HOST` (the address of this machine for a backend in a container, default `127.0.0.1`; `sso.spec.ts` and `webhooks.spec.ts` start a server on it), and `E2E_ADMIN_*` / `E2E_MANAGER_*` to override the seeded credentials.

Demo credentials: `admin@demo.staffscheduler.local / demo1234`.

CI job: `Frontend e2e (Playwright) [required]` in `.github/workflows/ci.yml`. Boots MySQL and Redis services, applies the migrations and verifies the rollback path, runs the backend integration suite, seeds demo data, starts the backend and frontend, runs Playwright, and uploads the HTML report and traces on failure.

| Spec | Flow |
|---|---|
| `accounts.spec.ts` | Admin gives an account a role and a password, and deactivates it; a new employee is invited, chooses a password and signs in |
| `api-outage.spec.ts` | The API stops answering: a page, a reload and a save each say so, nobody is sent to the login page, and each goes on when the API is back |
| `assign.spec.ts` | A planner puts a person on a shift from the shift panel |
| `attendance.spec.ts` | An employee punches in and out; their manager corrects and approves the record, closes the period and exports the hours |
| `audit-log.spec.ts` | Admin adds a person, finds the entry in the audit log with what was written, and in the exported file |
| `auth.spec.ts` | Admin signs in and reaches the dashboard; invalid credentials show an error |
| `authority.spec.ts` | An employee sees who manages their unit and who decides their time off |
| `calendar-feed.spec.ts` | A calendar address made in Settings gives a client without a session the shifts of its owner, until it is revoked |
| `contract-rule.spec.ts` | Admin raises the days off in a row a contract asks for, and the schedule lists the rule it now breaks, and for whom |
| `contracts.spec.ts` | A person gets a contract, then another that ends the first; the history keeps both |
| `cost-plans.spec.ts` | Admin sets a cost plan for a department; the dashboard compares its share of this month with the cost of the confirmed work, before and after the plan is changed, and drops the comparison when it is removed |
| `csv-import.spec.ts` | Admin imports a CSV file with a wrong row, sees its number and reason, corrects it, and an imported person signs in |
| `currency.spec.ts` | Admin changes the currency in Settings, and the employee list shows the hourly rate in it |
| `dashboard.spec.ts` | A manager of a new org unit sees the counters, the hours, the cost and the understaffed list follow one shift from open to staffed, confirmed and published |
| `declined-shift.spec.ts` | A person declines a published shift: the planner is told, the schedule lists the shift as short of people, and someone else gets it |
| `delegation.spec.ts` | The approver of a swap request hands it to a colleague by name, who is notified and approves it; an approver who is away delegates time-off decisions for the unit to a deputy, who decides until the delegation is revoked |
| `directory.spec.ts` | A person sees the additional fields an administrator gave them, and their vCard holds only those meant for it; a vCard file makes an account for each new address |
| `draft-and-changes.spec.ts` | An employee does not see a shift while its schedule is a draft, sees it once published, and is told when it is moved, taken away or cancelled |
| `employee-fields.spec.ts` | Admin requires the phone number in Settings: the employee form refuses a record without it with the message of the rule, and accepts one once the rule is removed |
| `employees.spec.ts` | The second page of the employee list shows other people; a skill given to a person is still there after a reload |
| `finished-schedule.spec.ts` | Admin archives a schedule that is over: the work on it counts as done, and neither the pages nor one opened before can change it |
| `governance.spec.ts` | Admin adds a responsibility rule, finds it in the matrix, turns it off and on, and deletes it |
| `kiosk.spec.ts` | Admin draws a geofence and registers a shared tablet; a person clocks in on the tablet, and on their own device is refused outside the geofence and accepted inside |
| `layout.spec.ts` | The demo banner covers neither a dialog nor the sidebar; pages in Arabic fit a phone and are mirrored |
| `leave-balance.spec.ts` | Admin gives a person 20 vacation days; after an approved request, the next one shows what is left |
| `live-updates.spec.ts` | With "My shifts" open, a person sees a shift just assigned to them, and the bell announcing it, within seconds and without a reload; once read, it stays read |
| `loans.spec.ts` | Admin asks to lend a person for one day and the manager of the borrowing unit approves; a planner of that unit alone can put them on its shift of that day, not of the next, and no longer once the loan is ended |
| `menus.spec.ts` | The shift card menu and the notification bell open, and their items take the click |
| `mobile-nav.spec.ts` | On a phone the menu button opens the drawer, and a link in it navigates |
| `modal-dialogs.spec.ts` | Each modal (approval workflow create and delete, pending-approval decision, delegation create and revoke, org-chart details) is filled and submitted with real clicks, so a layer over the dialog fails the run; the keyboard focus stays in an open dialog and returns to its opener |
| `navigation.spec.ts` | A manager and an employee open every entry of their menu, and no page sends a request the server refuses |
| `on-call.spec.ts` | A manager creates an on-call period, puts a person on it and changes its hours; the person is told, and sees it on their own page |
| `organization.spec.ts` | Admin creates a unit, a department and two people, edits each of them, and finds the people in the unit |
| `pairing-rule.spec.ts` | Admin keeps two people apart: generation leaves a place empty rather than put both on one shift, and fills it once the rule is deleted |
| `password.spec.ts` | A person changes their password and the old one stops working; a link from an administrator replaces a forgotten one |
| `person-limits.spec.ts` | Admin limits the weekly hours of one person: an assignment beyond them is refused with the reason, and accepted once the limit is raised |
| `personal-data.spec.ts` | Admin downloads the data of a person and erases it after typing the full name: the person can no longer sign in, and their shift ahead shows a cancelled, nameless assignment |
| `policies.spec.ts` | Admin locks a schedule; its manager cannot staff a shift, asks for an exception, and can once it is approved |
| `preferences.spec.ts` | A stated preference decides which of two equal people gets a generated shift |
| `previous-schedule.spec.ts` | Admin chooses the schedule a new period continues from, and the form shows it again later |
| `public-holidays.spec.ts` | Admin adds a public holiday to a unit; a manager sees it there, on the unit below and on the Schedule page, without the buttons to change it, until it is removed |
| `replan.spec.ts` | A planner rejects a proposed re-plan with a reason, then applies the next one |
| `reports.spec.ts` | A manager adds and approves a missing punch; Reports shows the punch without a shift, the rule a refused assignment broke and the skills of a department |
| `restricted.spec.ts` | An employee sees no administration entry and is refused an administration URL; a manager of one org unit sees only that unit's people, schedules and requests, and another unit's records are not found; a module the administrator disables leaves the menu and its page, and is back for an employee once enabled again |
| `roles.spec.ts` | A role created by the administrator opens the reports to the person who gets it, and closes them when revoked |
| `schedule-lifecycle.spec.ts` | Manager creates, staffs, generates, reviews and publishes a schedule; the assigned person sees the shift |
| `schedule.spec.ts` | Admin creates a schedule via the UI |
| `self-service.spec.ts` | A person takes an open shift, declares days an approver sees and removes, and withdraws approved leave |
| `session.spec.ts` | A new employee keeps working past the access token's life, turns on two-factor sign-in, signs out (the old cookies are refused), signs in with a code, and uses a recovery code once |
| `shift-swaps.spec.ts` | One employee proposes a swap, the other declines or accepts, their manager sees names, shifts and approves with a note, and both see the exchanged shifts; an open-board offer is withdrawn, then claimed |
| `sick-call.spec.ts` | A planner records a sick call and gives the shift to somebody else; both are told |
| `skills.spec.ts` | Only people who hold the skill a shift requires, at its level, can be picked for it |
| `sso.spec.ts` | Admin sets up an identity provider, a person signs in with it, somebody without an account is told so, and a deleted provider is not offered |
| `theme.spec.ts` | Theme toggle cycles between light and dark |
| `time-off.spec.ts` | An employee asks for time off; only the unit's manager gets it, approves or rejects with a note, and the employee sees the outcome and the note, or cancels |
| `timeline.spec.ts` | A planner finds an assigned shift on the line of its person, and hides it with the source and the dates |
| `translations.spec.ts` | A person reads the app in Spanish, with a word the administrator replaced, until the replacement is removed |
| `webhooks.spec.ts` | Admin adds a webhook, publishing a schedule sends its address a signed request, and the delivery is listed with the answer |

### Backend integration tests (real MySQL)

The mocked unit suites cannot catch drift between service SQL and the actual schema, so `backend/src/__tests__/integration/` runs the real Express app against a real MySQL server:

```bash
cd backend
DB_HOST=127.0.0.1 DB_USER=root DB_PASSWORD=... npm run test:integration
```

The suite provisions a throwaway `staff_scheduler_itest` database from the
migration chain, seeds minimal fixtures, then drops the database. It is
excluded from `npm test` (see `testPathIgnorePatterns`) and runs in CI inside
the e2e job, which already provides a MySQL service.

`api.integration.test.ts` has these layers, and one block per feature or fixed
defect that needs a real database:

- **Flows** — login/logout including JTI revocation, refresh-token rotation and
  reuse detection, `POST /assignments`, the delegation lifecycle, the user
  directory and the dashboard aggregates.
- **Every fixture-free GET** — asserting only that the statement
  runs, i.e. a status below 500. The subject is whether MySQL understood the
  query, not the response body: a 200, a 403 and a 404 all mean it did.
- **Fixture-free mutations** — the same assertion for the
  POST/PUT/PATCH endpoints that need no path parameter, with bodies built from
  the suite's fixtures. A 400 also fails the case: it means validation rejected
  the body and no SQL ran, so the endpoint would appear covered while nothing
  was tested.
- **Path-parameter mutations** — UPDATE and DELETE on a real
  row, including the membership join tables. A bogus id would short-circuit at
  the handler's existence check and never reach the mutation SQL, so each case
  creates its own disposable row through the admin connection and drives the
  endpoint against that id. The rows are disposable so a DELETE cannot remove
  one a later case depends on.
- **Workflow actions** — approve / reject / cancel for
  time-off, policy-exceptions and org-loans, plus the
  pending-approval decision actions (approve, reject, keep, open-to-structure,
  delegate). Each files a real request through its endpoint — which needs the
  requester's primary org unit to have a resolvable manager, wired in the
  block's fixture — then drives the action, reaching the decision
  state-machine SQL that is the app's most join-heavy path.
- **Remaining mutations** — the cheap-fixture endpoints the layers above
  missed (skills, directory fields, modules, bulk operations,
  on-call assignment, schedule duplicate, attendance, calendar tokens), the
  multi-actor shift-swap (two assignments on two users), and the CSV/vCard
  imports. The sweeps leave out
  `/auth/2fa` (turning it on for the shared administrator would end the session
  every later case uses) and `POST /schedules/:id/generate` (it runs the
  optimizer). Both have their own blocks in the same file.

**Adding an endpoint means adding it to the relevant sweep.** This is not
ceremony: on its first run the GET sweep found endpoints — `/audit-logs`,
`/notifications` and `/on-call/me` — returning 500 in every
deployment, which no mocked test had shown. A mocked pool asserts that a
service composed a particular SQL string, never that MySQL accepts it, so line
coverage says nothing about SQL correctness.

Bodies in the mutation sweep are thunks rather than literals, because
`it.each` evaluates its table when the module is collected — before `beforeAll`
inserts the fixtures — so a literal capturing a fixture id would send
`undefined` and be rejected before reaching the database.

### Documentation tables

`documentation.integration.test.ts` fails when a router has no row in the "Routers" table
(§4), or when the "Permission codes" table (§5) or the permission lists of the test helpers
differ from what the migrations grant.

### API contract fuzzing (every operation)

`backend/src/__tests__/integration/apiFuzz.integration.test.ts` (#908) fuzzes
every operation in `openapi.json` against the real app, a throwaway
`staff_scheduler_fuzz` database loaded with the demo seed, and a real Redis
(`REDIS_URL` is required). It runs in the `integration` gate like the suite
above. Requests are drawn from the spec's JSON Schemas with the seeded
mulberry32 stream of the property tests, in three classes per operation —
valid (real ids from the seeded database), boundary (length and numeric
limits, empty arrays, unicode, leap-day and DST dates) and malformed (one
mutation: wrong type, missing required field, out of range, oversized, wrong
root type, broken JSON, malformed path id) — sent as the demo Administrator
and as a low-privilege demo employee, both with real login cookies. Each
request is judged valid or invalid by the Zod schema the route actually
enforces (the operation → schema mapping comes from the same route scan
`npm run openapi:generate` uses), not by the generator, so Zod refinements the
JSON Schema cannot express never count as server defects.

Every response must: not be an undocumented 5xx; carry the envelope
(`{ success: true, data }` on JSON 2xx, `ApiError` on every error); match the
documented response schema where the spec declares one; use a documented
status; never accept an invalid request with a 2xx; never refuse a valid one
with an undocumented 400; never put a stack trace, SQL or a driver error in an
error body. The suite collects every failing response, prints one entry per
distinct signature (`METHOD /path | oracle | status`) with the smallest
reproducing request and its seed, and only then asserts.

Defects found but not yet fixed are listed in `KNOWN_FAILURES` in the test,
each signature against its open issue. An unlisted signature fails the run;
in the default configuration a listed one fails it as well when the operation
answered with that status and the failure did not appear, or when the
operation is no longer in the spec, so the entry is deleted in the PR that
fixes it. If the status never came back, the run says nothing about the entry
and it stays.

The default run (seed 908, one request per class, operation and actor) is
sized for CI. A larger campaign, inside `./scripts/verify-in-docker.sh shell`:

```bash
cd backend
TEST_SEED=42 FUZZ_ITERATIONS=20 FUZZ_REPORT=/tmp/fuzz.json \
  npm run test:integration -- apiFuzz
```

| Variable | Effect |
|---|---|
| `TEST_SEED` | Base seed (default `908`). Each case derives its own seed from it and its identity, which the report prints. |
| `FUZZ_ITERATIONS` | Requests per class, operation and actor (default `1`). |
| `FUZZ_OPERATIONS` | Regex over `"METHOD /path"`: fuzz only matching operations (the report's replay line uses it). |
| `FUZZ_REPORT` | Also write every failure signature, as JSON, to this file. |
| `FUZZ_NOW` | The instant the run happens at (default `2026-11-02T09:00:00Z`). |

The run happens at a frozen instant: the demo seed dates its rows relative to
"today" and the app compares them against "now", so with a real clock the
same seed would reach different outcomes on different days and the
"no stale entry" rule would fail builds by the calendar. JavaScript's `Date`
is faked (timers stay real) and every MySQL session of the seed and the app is
pinned with `SET TIMESTAMP`, which fixes `NOW()`, `CURDATE()` and column
defaults — all from the test, with no clock hook in application code.

`GET /events/stream` is the one operation not fuzzed: a server-sent-events
response never ends, so there is no status and body to judge.

### Finding code kept alive only by its tests

```bash
cd backend
npm run deadcode:tests
```

`knip.json` lists the test files as entry points. That is right for its
purpose — without it, every helper exported purely so a unit test can reach it
is reported as unused — but it also means anything a test reaches counts as
used, so production code kept alive by nothing but its own tests sits behind a
green dead-code gate. Three separate reviews found instances: `CryptoUtils`,
`HierarchyUtils` and `ResponseUtils`; `ResponseUtils.paginated`; and
`SkillService`, 634 lines implementing a skill catalog no route ever exposed.

Configuring knip with a production entry point does not substitute for this —
verified against the tree that still contained `SkillService`, it reported
nothing.

The script **warns and exits 0** by design. A test-only export is not
automatically a defect: internal helpers exposed for unit testing (`parseCsv`,
`hotp`, `buildVCard`), declared test hooks (`resetModuleCacheForTests`) and the
canonical constraint validator — which is by construction the specification
both scheduling engines are held to — are all legitimate. The output is a list
to judge, not a gate to satisfy.

### Workforce simulation harness

`backend/scripts/simulation/` contains a seeded workforce simulation that drives the real HTTP API, complementing the Playwright UI smoke tests:

```bash
cd backend
NODE_ENV=test npm run sim:run -- --departments="Emergency:40,Surgery:30" --rounds=2 --seed=424242
NODE_ENV=test npm run sim:campaign   # many simulations, each on a freshly created database
```

`sim:run` boots the app in-process on loopback (with the optimization worker, as `src/index.ts` runs it) and simulates an organization over rolling schedule periods. **Every actor action is an HTTP request made with that actor's own session**: each person logs in with their password, holds the `token` and path-scoped `refresh_token` cookies the server sets, is refreshed by the real rotation (explicitly once, and automatically whenever the access token expires), and logs out at the end — after which the replayed pre-logout cookies must be refused. Each actor reads its permissions and org-unit reach from `GET /auth/verify` and derives its expectations from them, so an authorization change alters what the run expects rather than breaking it. The database is read only by the verification step.

| Actor | Over its own session |
|---|---|
| Administrator | builds the structure (unit-scoped department heads, departments, rosters via `POST /employees/batch`); configures skills, contracts, shift templates, policies and a compliance preset, approval workflows, responsibility rules, roles, settings, modules, field policies, translations, SSO providers, kiosks, geofences; imports accounts by CSV and vCard; reviews cost plans, audit log, escalation |
| Department head | schedules, shifts (CSV import and by hand), on-call periods, loans; works the approval queue (decide through the entity route or the generic one, keep, delegate, open to the unit); attendance and policy-exception decisions; pairings, preferences, contracts, delegations, requests for policy exceptions; reports and exports; generation (queued and polled), publication, and re-planning of a published schedule (one proposal rejected, one applied) |
| Employee | time off, declared unavailability, open shifts, direct swaps (via swap candidates), open offers and claims, answers to swaps, assignment confirm/decline, clock-in/out, preferences, notifications, calendar tokens and feeds, dashboard, directory, timeline |
| Delegate | decides what was delegated or opened to their unit |
| Kiosk | punches people in and out with a device token (and a forged token must be refused) |

**Out-of-scope attempts are part of the run.** Each head aims every operation kind at another department in the first round (and two per round after): editing its people, schedules and department, lending its staff, approving its time off, reading its swaps. The only correct answer is 403 or 404; a success is reported as a `scope_leak` finding. Each employee likewise attempts something their permissions exclude.

**Verification.** Every filed request is checked against the database once decided (time off ↔ unavailability, loans in force, swaps ↔ assignment owners), every generated schedule is re-checked against the production `ComplianceEngine`, and the side effects of every other domain are re-read at the end (attendance, on-call, policy exceptions, delegations, pairings, cost plans, notifications read, calendar tokens, imported accounts, preferences), including that no approval created by the run is left pending.

**Operation coverage.** Every response is attributed to its operation in `backend/openapi/openapi.json`. The run fails if any operation is never reached, or is reached but never succeeds unless it is in the reviewed `NEVER_SUCCEEDS` list in `coverage.ts` (each entry states why). Requests that match no mounted route fail the run too. Destructive administrative operations run in a dedicated final step against entities created for the purpose, each read back afterwards.

**Findings.** A non-2xx on an action the actor is entitled to, any 5xx, a scope leak, or a database mismatch is a finding with seed, actor, request and response; the summary lists them deduplicated. Server-side errors (normally silent under `NODE_ENV=test`) are written to `sim-<timestamp>-server-errors.log` next to the run log, keyed by the request id the finding quotes.

Knobs (all on the CLI, so large runs can execute elsewhere): `--employees`/`--department` or `--departments="Name:count,..."`, `--requestsMin`/`--requestsMax` (per employee per round), `--rounds`, `--periodDays`, `--seed`, `--concurrency`, `--adminEmail`/`--adminPassword` (the bootstrap administrator; the demo seed's by default). `NODE_ENV=test` is required, and the run trusts one proxy hop so each actor's `X-Forwarded-For` address keys the login limiter (see `simEnv.ts`).

- `sim:campaign` fans out N runs over parallel lanes. Each run derives its org structure, pacing, and approval-authorization model deterministically from `--baseSeed`, and gets a fresh per-lane database (drop, re-create, schema init, demo seed). Requires root credentials via `DB_ROOT_PASSWORD` (or `MYSQL_ROOT_PASSWORD`). Results land in `backend/scripts/simulation/output/campaign-<timestamp>/` (`run-XX.log` per run plus `summary.log`); the exit code is non-zero if any run reports a verification failure.

### Load, concurrency and chaos harness

The simulation above drives an app it starts in its own process. `backend/benchmarks/load/` exercises the deployed shape over HTTP: the backend image behind the load balancer, with MySQL and Redis.

```bash
backend/benchmarks/load/run.sh load    # N concurrent sessions (admin, managers, employees of the demo seed)
backend/benchmarks/load/run.sh race    # many concurrent POST /assignments for one person (#829)
backend/benchmarks/load/run.sh chaos   # MySQL, Redis and one backend replica stopped and restarted mid-load
```

Each run records per-request latency and outcome (k6), reports throughput, exact latency percentiles and error rates per operation group, and afterwards checks MySQL for double bookings, validator violations, approvals decided twice and lost writes, against a baseline taken after seeding. It runs on Docker Compose by default and on Singularity/Apptainer instances (`LOAD_DRIVER=instances`) where there is no Docker daemon. How every figure is measured is in `backend/benchmarks/load/methodology.md`; the results, with the size of organization the system carries and the part that gives way first, are in `backend/benchmarks/performance.md`.

---

Planned work is tracked exclusively in [GitHub Issues](https://github.com/lucaosti/StaffScheduler/issues): every capability, refactoring or idea gets a small, atomic issue. This document describes the system as it exists; anything aspirational belongs in an issue, not here.
