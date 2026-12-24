# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Staff Scheduler is an enterprise workforce management system.

- **Backend**: Node.js/Express/TypeScript REST API — runs on port **3001**
- **Frontend**: React 18/TypeScript SPA (Vite) — runs on port **3000**
- **Mobile**: Capacitor wrapping the built frontend for iOS and Android (`mobile/`)
- **Database**: MySQL 8.4 LTS (schema in `backend/db/migrations/` — dbmate SQL migrations)
- **Optimizer**: Python 3.8+ with Google OR-Tools CP-SAT, invoked via `child_process` from `backend/src/optimization/ScheduleOptimizerORTools.ts`

## Commands

The repository is an **npm workspaces monorepo**: run `npm install` once at the
repo root (single root `package-lock.json`; also compiles
`packages/shared`, the shared Zod-schema/type package both apps import).
Never run `npm install` inside `backend/` or `frontend/`.

**Run everything through Docker.** The verification gate, a seeded dev server
and every check below run in containers via `./scripts/verify-in-docker.sh`
(`all` by default; gate names, `serve`, `shell`, `down` — see
`scripts/verify.sh`). Do not install MySQL, Python packages, browsers or other
tooling on the host, and do not start host servers: results must not depend on
the host OS. The npm commands below are what the container runs; use them
inside `./scripts/verify-in-docker.sh shell`.

### Backend (`cd backend`)

```bash
npm run dev          # Start dev server with hot reload (nodemon + ts-node)
npm run build        # Compile TypeScript → dist/
npm run start        # Run compiled production build
npm run db:init             # Apply all pending schema migrations (alias of db:migrate)
npm run db:migrate          # Apply all pending schema migrations (dbmate up)
npm run db:migrate:status   # Show applied/pending migrations
npm run db:migrate:new -- <name>  # Create a new empty migration file
npm run db:migrate:rollback # Roll back the most recent migration
npm run db:seed:demo        # Populate with realistic demo data (idempotent)
npm run db:seed:production  # Seed from scripts/fixtures/production/config.json (first deployment)
npm test             # Run all tests (Jest + ts-jest)
npm run test:watch   # Tests in watch mode
npm run test:coverage
npm run lint
npm run lint:fix
```

Run a single test file:
```bash
npx jest src/__tests__/meta-jest-verification.test.ts
```

Run tests by name pattern:
```bash
npx jest --testNamePattern="should create assignment"
```

### Frontend (`cd frontend`)

```bash
npm start            # Dev server; proxies /api/* to http://localhost:3001
npm run build        # Production bundle
npm test             # Run all tests (Jest, single pass — not a watch mode)
npm run test:coverage
npm run lint
```

### Docker (from project root)

```bash
./start.sh           # Start all services in production mode
./start-dev.sh       # Dev mode with volume mounts
./stop.sh
./build.sh
```

## Architecture

### Backend

The MySQL connection pool is owned by the `database` singleton, obtained once in `src/index.ts` and **injected into every router factory** through `buildApp` in `src/app.ts` (`createAssignmentsRouter(pool)`, etc.). Each service receives the pool via its constructor. No global service singletons — except the `database` singleton in `src/config/database.ts`, used directly by health checks and the auth middleware.

```text
backend/src/
├── index.ts                   # Process bootstrap: pool, workers, server start, shutdown
├── app.ts                     # buildApp(): middleware and route mounting under /api/v1
├── config/
│   ├── index.ts               # All env var reads; fail-safe defaults
│   ├── database.ts            # Singleton Database class (pool, query helpers, transactions)
│   ├── redis.ts               # Redis client (on by default; in-process fallback)
│   └── logger.ts              # Winston singleton — use this, never console.log/error
├── errors/                    # AppError hierarchy — services throw these, never format HTTP
├── middleware/
│   ├── auth.ts                # JWT verification → req.user; authenticate, requirePermission, requireModule
│   ├── validation.ts          # Zod-based validateBody / validateParams helpers
│   └── requestContext.ts      # AsyncLocalStorage request IDs; X-Request-Id response header; getRequestId()
├── observability/
│   ├── metrics.ts             # Prometheus registry, HTTP histogram, DB-pool + queue gauges
│   ├── tracing.ts             # OpenTelemetry SDK (env-gated) + request-id span correlation
│   └── otel-bootstrap.ts      # Imported FIRST by index.ts so instrumentation can patch libs
├── schemas/                   # Re-exports the canonical Zod schemas from @staff-scheduler/shared
├── routes/                    # One file per resource; factory pattern createXxxRouter(pool)
├── services/                  # Stateless business logic classes, constructed with Pool
│   ├── RbacService.ts         # Permission resolution, org-unit scoping, role grants
│   ├── DelegationService.ts   # Temporary authority transfer between users
│   ├── ApprovalWorkflowService.ts    # CRUD for approval workflows and steps
│   ├── ApproverResolutionService.ts  # Resolves who must decide a step
│   ├── ApprovalDecisionService.ts    # Decisions and escalation (run via POST /approval-workflows/escalate)
│   ├── ApprovalStateMachine.ts   # THE authority on legal approval transitions — see below
│   ├── OptimizationQueue.ts   # BullMQ schedule-optimization jobs (202 + status/cancel)
│   ├── MailerService.ts       # nodemailer transport, gated by isEmailConfigured()
│   ├── OutboxWorker.ts        # Delivers email_outbox rows (at-least-once, retries)
│   ├── PasswordTokenService.ts # One-time links for password reset and invitation
│   ├── ModuleService.ts       # Runtime module enable/disable with in-process cache
│   ├── AssignmentValidator.ts # Validation logic extracted from AssignmentService
│   ├── AssignmentOrchestrator.ts  # Orchestration logic extracted from AssignmentService
│   ├── ScheduleOptimizationOrchestrator.ts  # Optimization orchestration from ScheduleService
│   ├── AutoScheduleInputLoader.ts   # Every read an auto-schedule run performs
│   ├── autoScheduleProblem.ts       # Pure OptimizationProblem builder (no I/O)
│   └── (other per-domain services)
└── optimization/
    ├── ScheduleOptimizerORTools.ts  # Spawns backend/optimization-scripts/schedule_optimizer.py
    ├── constraintValidator.ts       # Facade re-exporting constraints/* — the one import surface both engines use
    └── constraints/                 # Per-family constraint modules: hardConstraints, coverage, restAndTimeOff,
                                      # equity, shiftPatterns, qualifiedStaff
```

**Approval transitions**: every status change on `pending_approvals` derives its target
through `ApprovalStateMachine.nextState()` — never a status literal. The machine declares
the only legal transitions (pending → approved/rejected/escalated; those three terminal)
and throws `ConflictError` otherwise, so an illegal transition is impossible by
construction. Keep the raw-SQL `WHERE status = 'pending'` guard as the concurrency backstop.

**Notification emails** use a transactional outbox: `NotificationService.notify()` writes
the in-app row and (only when `isEmailConfigured()`) the `email_outbox` row in one
transaction; `OutboxWorker` delivers them with retries. Never send email inline from a
request handler.

**Route → Service pattern**: Routes validate input (via Zod middleware), instantiate a service, call one method, and return JSON. Services own all SQL and business rules; they throw named errors on failure.

**Auth middleware** (`src/middleware/auth.ts`):

- `authenticate` — Verifies JWT, loads the user from DB, resolves effective permissions via `RbacService.getEffectivePermissions()` (union of role grants + active delegations), computes `allowedOrgUnitIds` (role scope) and `delegationScopes` (per-code scope of delegated permissions), and attaches the enriched `User` to `req.user`. Must be applied first on all protected routes.
- `requirePermission(code)` — Authorization guard; returns 403 if the authenticated user does not hold the given permission code. Apply after `authenticate`. Example: `requirePermission('schedule.manage')`.
- **Org-unit scope and ownership** live in `services/access/AccessPolicy.ts` (`scopeFor`, `scopeFilter`, `assertInScope`, `assertOwnerOr`), never in a handler. Routes declare them with `middleware/accessScope.ts` after their `validate*` middleware — `scope.reach(code, kind, 'params.id')` for a row (or a body id: `'body.shiftId'`, `'body.rows[].userId'`), `scope.ownerOr(code, kind, at)` where the owner passes without the permission — and list routes pass `scopeFilter(req.user!, code)` to the service, whose SQL must match nothing for an empty scope. Out-of-scope is 404 (as for a missing row), never 403. A person in no org unit is out of scope for a scoped caller; only account placement opts in (the `placeableUser` kind, and account edits through `UserAuthorityService`). Never read `allowedOrgUnitIds`/`delegationScopes` directly: scope is per permission. Account writes go through `services/access/UserAuthorityService.ts`, built with the permission that admits the surface.
- **Authorization matrix**: every mounted operation must have an entry in `backend/src/__tests__/integration/authorizationMatrix.ts` (permission, ownership, scope rule); `authorization.integration.test.ts` fails on a missing entry (per method), a gate that differs from the route's chain, a `unit` operation without a cross-unit probe, a `filtered` one without a list probe, or an `org`/`shared`/`gap` entry without a reason (gaps reference #926). Add the entry (and probe) in the same PR as the route. Classifying an operation `org`, `shared` (reads only) or `gap` makes its codes — route gate, scope guards and declared `handler` codes alike — organization-wide: they drop out of `AccessPolicy.UNIT_SCOPED_PERMISSIONS` (the suite derives that set from the table) and can no longer be delegated for one org unit. A signed-in entry with an empty `requires` must declare `handler` (even `[]`) unless it is self-service or owner-decided.
- `requireModuleForUser(code)` — Feature-flag guard; returns 404 (not 401) for a module disabled for the caller's organization. Apply after `authenticate`; this is the guard every gated router uses.
- `requireModule(code)` — The same guard without a user, applied before `authenticate`; used only by the kiosk punch route.
- `userHasPermission(user, code)` — Helper for finer-grained in-handler authorization checks without adding a middleware layer.

**Password reset and invitations**: one mechanism, `PasswordTokenService`. An account is created with exactly one of `password` or `sendInvitation: true` (enforced by the shared schemas, imports included). A link is `<first CORS_ORIGIN>/set-password#token=…`; `password_tokens` holds one hashed token per person, so issuing replaces and using deletes. The raw token is never stored or logged: an `email_outbox` row names the person and `OutboxWorker` creates the token when it sends. Without email the API returns the link once as `invitationLink`, and self-service reset is off (`passwordResetAvailable` in `GET /system/info`). The reset request answers before looking the address up; keep it that way. See DOCUMENTATION.md §5.

**Error handling**: Services throw typed errors from `src/errors` (`NotFoundError` 404, `ConflictError` 409, `ForbiddenError` 403, `ValidationError` 400, `UnauthorizedError` 401); plain `Error` is reserved for internal faults (500). Route handlers do not catch errors — a rejected `async` handler's promise reaches the central `errorHandler` middleware (`src/middleware/errorHandler.ts`) on its own, which renders the envelope. (Express 4 needed every route handler wrapped in an `asyncHandler` helper to get this; Express 5 forwards it natively, so that wrapper was removed — #580.) Never dispatch on `error.message` substrings (an ESLint rule enforces this in `src/routes`). Custom error codes (e.g. `TOTP_REQUIRED`, `INVALID_STATUS`, `DELEGATION_INVALID`) are preserved by catching the typed error in the route and re-rendering with the custom code.

`UnauthorizedError` is the one member of the hierarchy no service throws: authentication is decided in `authenticate` middleware, which returns its envelope directly rather than throwing — not because a throw would be lost (Express 5 forwards a rejected middleware the same way it forwards a rejected route handler), but because the class cannot express the codes this path needs (`MISSING_TOKEN`, `INVALID_TOKEN`, `TOKEN_REVOKED`), which the frontend's refresh logic distinguishes. The class stays available for any service that genuinely needs a plain 401.

### Frontend

```text
frontend/src/
├── index.tsx / App.tsx        # Entry point and React Router v6 routing
├── contexts/AuthContext.tsx   # Global JWT state (login / logout / token refresh)
├── api/                       # Generated OpenAPI types (schema.ts) + typed fetch client
├── lib/queryClient.ts         # Shared TanStack Query client (one cache for the app)
├── hooks/                     # Server-state hooks: queries + mutations, one file per domain
├── services/
│   ├── apiUtils.ts            # Shared ApiError, handleResponse<T>, getAuthHeaders
│   └── (authService, employeeService, shiftService, scheduleService, ...)
├── pages/                     # Route-level components
├── components/                # Reusable UI (incl. QueryState, ErrorAlert)
├── test-utils/                # renderWithClient — render helper with an isolated QueryClient
└── types/index.ts             # Canonical TypeScript interfaces — single source of truth
```

**Server state belongs in TanStack Query hooks, not in components.** A page reads data
through a hook in `hooks/` and mutates through that hook's mutations, which invalidate the
affected query key. Do not add `useState` loading/error flags, mount-fetch effects, or
manual "reload after save" calls to a page — that is exactly what the hooks replace.
Gate optional fetches with `enabled` rather than conditional effects.

Wrap async regions in `QueryState` (and use `ErrorAlert`) so loading/error/empty states
look the same everywhere. **Any test that renders a component using a query hook must
import `render` from `src/test-utils/renderWithClient`** — plain RTL `render` throws
"No QueryClient set".

Forms use React Hook Form with `zodResolver` over the schema from
`@staff-scheduler/shared`, so client validation is the server's by construction (see
`CreateScheduleModal` for the pattern).

Service files use the generated typed client (`src/api/client`) where the endpoint exists
in the OpenAPI spec; otherwise they import `handleResponse` and `getAuthHeaders` from
`./apiUtils` — never re-defined locally. Import `ApiError` from `./apiUtils` only if a
service needs to catch or throw typed API errors.

The frontend dev server proxies all `/api/*` requests to `http://localhost:3001` (via `server.proxy` in `frontend/vite.config.ts`).

### API Response Contract

All backend endpoints follow this format:

```json
{ "success": true, "data": <T>, "message": "..." }
{ "success": false, "error": { "code": "ERROR_CODE", "message": "Human-readable message" } }
```

The `code` field is required in all error responses.

## Key Conventions

- **Language**: All code, comments, UI strings, and documentation must be in **English**.
- **Logging**: Backend routes must use `logger.error(...)` (Winston). Never use `console.error`.
- **Type safety**: No `@ts-ignore`. No local type duplicates — import from `types/index.ts` (frontend) or `src/types/index.ts` (backend).
- **Database**: No ORM. Raw SQL with `mysql2/promise`. All schema changes are dbmate migrations in `backend/db/migrations/` (create one with `npm run db:migrate:new -- <name>`; every migration needs both `-- migrate:up` and `-- migrate:down` sections). Never edit an already-merged migration. The password column is `password_hash` (never `password`).
- **Auth**: Protected routes apply `authenticate` middleware first, then `requirePermission('permission.key')` for the required permission code. Do not use `requireAdmin`, `requireManager`, or `requireRole` — these do not exist. Permission gating is always code-based.
- **Validation**: Use `validateBody(schema)` / `validateParams(schema)` / `validateQuery(schema)` from `src/middleware/validation.ts` with Zod schemas from the shared package `@staff-scheduler/shared` (imported via `src/schemas`, which re-exports it — the package is canonical). Do not use `express-validator`. The OpenAPI request bodies and the frontend typed client are both generated from these schemas, so changing one updates the whole contract.
- **No fake async**: Do not simulate API calls with `setTimeout`. If a feature is not yet implemented, leave the handler empty with a comment — never show a false success alert.
- **Documentation files**: Only `README.md` and `DOCUMENTATION.md` as markdown files in the project root (plus `CLAUDE.md` and `.github/`, which holds the contributor guide `.github/CONTRIBUTING.md`). Do not create additional root-level `.md` files.
- **OpenAPI**: request bodies AND query `parameters` in `backend/openapi/openapi.json` are GENERATED from the shared Zod schemas — never edit either by hand; run `npm run openapi:generate` (backend) after changing a schema, a `validateBody` or a `validateQuery` middleware (CI fails on drift). **Every mounted operation must have a spec entry**, whatever middleware it carries: a route with only `validateParams` produces no generated artefact, and it used to be skipped before the presence check ran — so read-one and delete-one endpoints could be mounted with no OpenAPI entry while generation reported success. The query check is bidirectional: a spec parameter with no `validateQuery` behind it fails generation, and so does a handler reading `req.query` (or `req.body`) directly instead of through a schema. Both directions resolve `$ref` parameters before classifying them — a `$ref` entry has no `in`, so `parameter.in === 'query'` silently skips it, which is how two reusable components published a phantom `limit` on six operations. Query parameters are always generated, so never add one via `$ref`; only the structural `id` path parameter is a legitimate reference, and a `components.parameters` entry nothing references fails generation. The `components.schemas` for the shared domain entities are generated too, from the same Zod schemas that define their types in `packages/shared/src/domain.ts` (each type is a `z.infer`, never a second hand-written copy) — add an entity there and to `DOMAIN_COMPONENTS` to move it from hand-written to derived. Curated prose (summaries, responses, parameter `description` text) is still edited in the file and survives regeneration. Update `DOCUMENTATION.md` in the same PR when endpoints change.
- **Dates**: a `DATE` column is a calendar day. Read it with `DateUtils.toDateString`, never `toISOString()` (mysql2 returns it at local midnight); do day arithmetic on `YYYY-MM-DD` strings with `dateToMs` / `DAY_MS`. Test fixtures standing in for the driver use `driverDate()` from `src/__tests__/helpers/driverDate`. Both suites must pass off UTC — CI runs them under `America/Los_Angeles` and `Pacific/Auckland`.
- **Tests**: a test file that declares top-level `const`s but has no top-level `import`/`export` is a *global script* under ts-jest and its names collide with other suites (`TS2451: Cannot redeclare block-scoped variable`). Add `export {};` to such files. Frontend tests that render a component using a query hook must import `render` from `src/test-utils/renderWithClient`.
- **Database triggers**: always give a trigger a `BEGIN ... END` body, even for a single statement. `mysqldump` wraps trigger bodies in a `/*!50003 ... */` comment; with a bare single statement its terminating `;` lands inside that comment and the dump cannot be restored (the backup-restore CI job catches this).
- **Observability**: new metrics are registered on the shared registry in `src/observability/metrics.ts`. Never label a metric with a raw path, id or other unbounded value — use the matched route pattern, as the HTTP histogram does.

## Workflow (issue-first)

- **No significant change without a GitHub Issue.** Before implementing
  anything, check whether an adequate issue exists; if not, create one first.
  Every implementation, refactoring, bugfix or improvement starts from an
  issue, gets its own branch from main, and lands via a PR that references it
  (`Closes #n`). The development history must be reconstructable from
  issues and PRs alone.
- Issues are small, atomic, well described, and cross-linked when related.
  New ideas discovered mid-work become new issues, not scope creep.
- **GitHub Issues only** — do not use GitHub Projects, and remove any
  reference to them found in docs.
- Planned/aspirational work never lives in Markdown files: documentation
  describes the system as it exists; roadmap material belongs in issues.
- A change is complete only when implementation, tests, documentation and
  rationale comments (why this design, which alternatives were rejected and
  why) are all updated together in the same PR.

## Authoring Rules

- **Single author**: All commits must be authored by `Luca Ostinelli <ostinelliluca2@gmail.com>`. No co-authors, no automated bot signatures.
- **No AI references**: Do not include any reference to Claude, Anthropic, AI tooling, or "Generated with…" footers in commit messages, source code, or documentation. The only exception is this `CLAUDE.md` file itself.
- **Verification before commit**: `git log --pretty='%an %ae %s' | grep -iE 'claude|anthropic|co-authored'` must return empty.
- **Branch naming**: one branch per feature/fix. Prefixes: `feat/`, `fix/`, `refactor/`, `docs/`, `chore/`.

## Environment Setup

Backend requires `backend/.env` (copy from `.env.example`):

```text
DB_HOST=localhost  DB_PORT=3306  DB_USER=...  DB_PASSWORD=...  DB_NAME=staff_scheduler
JWT_SECRET=...  JWT_EXPIRES_IN=15m  JWT_REFRESH_EXPIRES_IN=30d
BCRYPT_ROUNDS=12
CORS_ORIGIN=http://localhost:3000
```

**Sessions**: short-lived access token (`JWT_EXPIRES_IN`, default `15m`) in the
`token` cookie, plus a rotating refresh token (`JWT_REFRESH_EXPIRES_IN`, default
`30d`) in the `refresh_token` cookie, whose path is **derived from the prefix the request arrived on** (`/api/auth/refresh` or `/api/v1/auth/refresh`). A browser sends a path-scoped cookie only to paths starting with the cookie's path, so a hardcoded path meant a client using the canonical `/api/v1` prefix exclusively never had the cookie sent to its refresh endpoint — its session died at the first access-token expiry. Derived rather than widened to `/api`: a wide path would attach the long-lived refresh token to every API call, which is the exposure the narrow scope exists to prevent.
`RefreshTokenService` stores only the token hash, rotates on every `/refresh`,
and revokes the whole family on reuse of a spent token. `POST /api/auth/refresh`
is NOT behind `authenticate` — it works precisely when the access token has
expired. The frontend refreshes proactively (`AuthContext`) and on mount.
Logout is `POST <prefix>/auth/refresh/logout` for the same path reason (the
only other place the cookie is sent), likewise not behind `authenticate`; it
revokes the token's family. Password changes and deactivation revoke every
refresh token of the user (`UserService`).

Frontend optionally uses `REACT_APP_API_URL` — the full API base including the version prefix, e.g. `http://localhost:3001/api/v1`; default `/api/v1`, which the dev proxy handles. It is injected at build time from the process environment.

**Optional subsystems**, all off/no-op unless configured — none is required to run locally:

| Env | Effect |
|---|---|
| `REDIS_URL` / `REDIS_ENABLED` | Shared caches, SSE fan-out and the BullMQ optimization queue. On by default with an in-process fallback; without Redis, `/generate` runs synchronously. |
| `METRICS_TOKEN` | Bearer token required to scrape `GET /metrics`. Unset leaves it open (dev only). |
| `OTEL_ENABLED` / `OTEL_EXPORTER_OTLP_ENDPOINT` | Starts OpenTelemetry tracing; spans carry `request.id`. |
| `EMAIL_HOST` + `EMAIL_USER` + `EMAIL_PASSWORD` | Enables real email delivery via the outbox, self-service password reset included. Without them no email intent is recorded at all. |
| `DB_REPLICA_HOST` | Routes `ReportsService`/`CalendarService`/`AuditLogService` SELECTs to a MySQL read replica. Unset leaves `createReadPool` returning the primary pool unchanged — see DOCUMENTATION.md §10a. |
| `GUSTO_API_KEY` + `GUSTO_COMPANY_ID` | Enables payroll export to Gusto. Without them `GustoProvider` refuses to run rather than sending anywhere — see DOCUMENTATION.md §7e. |
| `FCM_SERVER_KEY` | Enables native push delivery to Android via FCM's legacy HTTP API. Without it, an android device token's send fails loudly rather than silently — see DOCUMENTATION.md §7c. |
| `APNS_KEY_ID` + `APNS_TEAM_ID` + `APNS_PRIVATE_KEY` + `APNS_BUNDLE_ID` | Enables native push delivery to iOS via APNs (all four required together). Without them, an ios device token's send fails loudly rather than silently — see DOCUMENTATION.md §7c. |

## Observability and operations

`GET /metrics` exposes Prometheus metrics; OpenTelemetry tracing is env-gated. The
optional stacks run as compose profiles: `docker compose --profile ops up` (Prometheus,
Grafana, Loki, Promtail — config in `ops/`) and `docker compose --profile backup up`
(scheduled `mysqldump` with retention; `ops/backup/`). Restores are proven by the
`backup-restore` CI job, not assumed.

The backend is stateless (shared state in Redis), so it scales horizontally:
`docker compose -f docker-compose.yml -f docker-compose.scale.yml up -d --scale backend=2`
puts N replicas behind an nginx load balancer, and `ops/deploy/rolling-deploy.sh`
performs a rolling deploy that **fails if any request is dropped**. Never give the
backend service a `container_name` — it would make the service un-scalable. Any nginx
proxying to `backend` must use the Docker resolver with a variable `proxy_pass`,
otherwise it pins to one replica. See DOCUMENTATION.md §10a for the runbooks.

## Optimization Engine

Two engines produce schedules: the Python OR-Tools CP-SAT solver (optimal) and a
TypeScript greedy engine (fast, best-effort). `OPTIMIZATION_ENGINE` selects which
runs — **default `or-tools`**:

- `or-tools`: attempt the optimum first. If Python/OR-Tools is unavailable the
  run degrades to greedy, but never silently — the result carries
  `engine: 'greedy'`, `degraded: true` and a reason, a warning is logged, and
  the UI flags the schedule as a draft.
- `greedy` (legacy alias `javascript`): use the greedy draft engine on purpose
  (`engine: 'greedy'`, `degraded: false`).

Install the Python solver:

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r backend/optimization-scripts/requirements.txt
python3 backend/optimization-scripts/schedule_optimizer.py --help
```

The backend spawns `python3` from `PATH`, so run it (and its tests) with the
environment active. Without OR-Tools the CP-SAT half of the parity suite skips
and `npm run test:coverage` falls below the threshold.

Both engines are held to one shared hard-constraint definition in
`backend/src/optimization/constraintValidator.ts`. The parity suite
(`backend/src/__tests__/optimizer.parity.test.ts`) runs both engines against it,
so any constraint drift between them is a red test. In CI the CP-SAT half is
mandatory (`REQUIRE_ORTOOLS=1`); locally it self-skips if OR-Tools is absent.
Any change to the scheduling constraints must update the validator first, then
both engines, keeping the parity suite green.
