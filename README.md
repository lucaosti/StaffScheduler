# Staff Scheduler

Workforce scheduling and shift-management system: a Node.js + TypeScript +
Express + MySQL API, a React + TypeScript SPA, a Capacitor mobile wrapper, and
a constraint-programming optimizer in Python (Google OR-Tools CP-SAT) with a
TypeScript greedy fallback.

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D22.12-brightgreen.svg)
![React](https://img.shields.io/badge/react-18-blue.svg)
![TypeScript](https://img.shields.io/badge/typescript-5.x-blue.svg)

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Install with Docker](#install-with-docker)
- [Quick start](#quick-start)
- [Commands](#commands)
- [Configuration](#configuration)
- [Project layout](#project-layout)
- [Testing and continuous integration](#testing-and-continuous-integration)
- [Documentation](#documentation)
- [Technology stack](#technology-stack)
- [Contributing, security, license](#contributing-security-license)

## Features

The core is always on. [Optional modules](#optional-modules) are off on a new
installation. "API only" marks what has no page in the app. Open defects are
tracked as [issues](https://github.com/lucaosti/StaffScheduler/issues).

### Scheduling

- Schedules per department and date range, which move from `draft` to
  `published` to `archived`. A schedule can be duplicated onto new dates, and
  names the one before it so that rest is checked across the boundary.
- Shifts with a time window, minimum and maximum staffing and required skills,
  including overnight shifts. A skill can ask for a level from everyone, or for
  a number of people at a higher one.
- Reusable shift templates, which carry the same requirements. "From
  template" on a draft schedule fills a date range with one, and a new shift
  can start from one. A shift stays within the dates and department of its schedule.
- Assignments checked before they are written for double-booking, skills,
  availability, working-time limits and compliance rules. Employees confirm or
  decline their own.
- Unpaid breaks on shifts and templates, which do not count as work.
- A timeline of shifts and on-call duties across org units.
- Re-planning of a published schedule as a proposal: the page shows what
  changes for whom, and a manager applies or rejects it with a reason.

### Automatic scheduling

`POST /api/v1/schedules/:id/generate` runs one of two engines held to a single
constraint definition by a parity test suite:

| Engine | Role | Requires |
|---|---|---|
| OR-Tools CP-SAT (Python) | default, searches for the optimum | Python with the pinned `ortools` |
| Greedy (TypeScript) | draft engine and signalled fallback | nothing |

When the solver is unavailable the run degrades to greedy and says so
(`engine: "greedy"`, `degraded: true`, a reason), and the UI marks the result
as a draft. With Redis configured, generation runs as a background job.
Constraints, objective levels and the fallback rules are in
[`DOCUMENTATION.md` §6](./DOCUMENTATION.md#6-scheduling-engine).

### Requests and approvals

- Time off: request, approve or reject, cancel until it starts. The optimizer and
  manual assignment both respect approved absences, of whole days or of some
  hours. The form and the approver see how many days of the year's leave a
  vacation uses, public holidays left out. People can also declare days they
  cannot work, which needs no approval; whoever approves their time off sees
  those days and can remove them. A manager can record a sick
  call for someone else, and the shifts an absence leaves open are listed with a
  link to staff them.
- Shift swaps: the colleague accepts first, then a manager approves. An
  open-shift board lets a shift be offered and claimed.
- Open shifts: a person takes a published shift of their department that is still
  short of people, and the manager is told.
- Multi-step approval workflows, with approvers resolved from the org
  structure, and delegation of decisions. Overdue steps escalate on
  their own to the next manager above.

### Workforce

- Employees with skills, hourly rate, position and contact data. They are
  deactivated, never deleted. An administrator sets the field rules, and can
  export or erase the personal data of a person.
- Employment contracts with working-time limits and an effective date, and the
  mark of who normally works at night.
- Working-time policies for the whole organization: daily rest, days in a row,
  weekly hours in any 7 days or on average, breaks in long shifts and the hours
  of night workers. One preset fills in the basic EU limits.
- Pairing rules: two people who must not share a shift, or one who works only
  next to another. Automatic scheduling keeps them.
- Departments, and an org-unit tree with memberships and an org chart.
- A directory with custom fields and vCard import and export.
- A skills catalogue, and a report of the skills a department lacks.
- CSV import of employees and shifts, with a template and the refused rows by
  number.
- Preferences for shifts, set by the employee. Working-time limits are set by a
  manager.

### Attendance

Employees clock in and out, and a manager corrects, approves or rejects each
record, or adds one that is missing. A timesheet shows the hours per person of
an org unit: ordinary, overtime, night and Sunday. A manager closes a period to
lock its hours, and the records and the hours of a closed period can be exported.

### Security and access control

- A short-lived access token and a rotating refresh token in httpOnly cookies,
  with reuse detection and revocation on the server.
- Invitations and password reset through one-time links, sent by email or,
  without email, handed over by the administrator.
- Two-factor authentication with TOTP and recovery codes, passkeys (WebAuthn)
  or one-time codes by email.
- Configurable roles and permission codes, resolved from the database and
  scoped to org units, and temporary delegations that expire.
- An audit log of privileged actions, which can be filtered and exported.
- A rate limit per signed-in person, or per IP address before the sign-in,
  counted once for the whole deployment.

### Notifications and calendar

- Notifications in the app, which appear without reloading the page.
- Email through a transactional outbox and Web Push, each active only when
  configured.
- Personal, department and aggregate iCal feeds, with named tokens that can be
  revoked one by one.

### Reporting

Dashboard figures, and reports on hours, cost and fairness with charts and CSV
export (XLSX is API only). Further reports list the broken working-time rules
per day and the attendance records that do not match a shift. The members of an
org unit at a past date are API only.

### Optional modules

An administrator turns a module on in Settings → Modules. While it is off, its
pages are hidden and its API routes answer 404.

| Module | What it adds | State |
|---|---|---|
| On-call | on-call periods per department with capacity limits | |
| Employee loans | lending a person to another org unit, with approval | |
| Policy exceptions | requesting and approving an exception to a policy | |
| Kiosk and geofence | a shared tablet for clocking in, and clock-in bound to a place | the mobile app does not ask for the location permission, so people in a geofenced department cannot clock in from it |
| Budgets | cost plans, planned against actual labor cost, staffing averages | |
| Governance | responsibility rules, authority view, role history | |
| Single sign-on | sign-in through OIDC providers | sign-in does not use PKCE yet ([#874](https://github.com/lucaosti/StaffScheduler/issues/874)); not in the mobile app |
| Integrations | signed webhooks, native push | native push does not deliver ([#831](https://github.com/lucaosti/StaffScheduler/issues/831)) |

### Platform

- English, Italian, Spanish and Arabic (right to left), with translation
  overrides.
- A Capacitor project that wraps the app for iOS and Android. It has not been
  run on a device or simulator yet
  ([#961](https://github.com/lucaosti/StaffScheduler/issues/961)).
- An OpenAPI 3.1 contract, served as Swagger UI at
  `http://localhost:3001/api/docs`.
- Prometheus metrics and OpenTelemetry tracing.
- Scheduled backups. CI restores one on every change to the backup scripts or
  the schema, and on a schedule.
- Scripts for the Grafana and Loki stack, horizontal scaling behind nginx,
  rolling deploys and a read replica. CI does not run them.

## How it works

1. **Model the organization** — an administrator creates departments and org
   units, defines roles and permissions, and registers employees with their
   skills, contracts and memberships.
2. **Define the work** — shifts are created per schedule and department, each
   declaring its time window, staffing and required skills.
3. **Build the schedule** — assignments are created manually or generated by
   the optimizer, which honours time off, preferences, contracts and policies.
   The schedule is then published.
4. **Run the day-to-day** — employees confirm assignments, request time off
   and swaps, and clock in; managers decide requests through the approval
   workflows and watch coverage from the dashboard and reports.
5. **Govern and audit** — privileged actions land in the audit log, optional
   modules are switched on and off at runtime, and delegations cover absences without
   permanent role changes.

## Install with Docker

The production stack needs only Docker with Compose v2.

1. Copy `.env.example` to `.env`:

   ```bash
   cp .env.example .env
   ```

   Set `TZ` to the time zone of your organization, for example `Europe/Rome`.
   Shift times and the current day follow it, so set it before the first use
   ([what a later change does](./DOCUMENTATION.md#time-zone)).

   Set `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD`, `REDIS_PASSWORD`, `JWT_SECRET`
   and `GRAFANA_ADMIN_PASSWORD` to random values, for example from
   `openssl rand -hex 32`. The database and Redis passwords become part of a
   URL, so avoid the characters `@ / : #`.

2. Build and start the stack. This also creates the database schema:

   ```bash
   docker compose up --detach --build --wait
   ```

3. Describe your organization and create the first administrator:

   ```bash
   cp backend/scripts/fixtures/production/config.template.json \
      backend/scripts/fixtures/production/config.json
   ```

   In `config.json`, delete the `_instructions` entry and replace every `TODO_`
   value: administrator credentials, departments, skills, shift templates and
   system settings. Then run:

   ```bash
   docker compose run --rm --build seed
   ```

   The seed can run again safely: it creates the administrator only if the
   address does not exist. It inserts no employees, schedules or shifts.
   `config.json` holds a password and is git-ignored.

4. Open <http://localhost:3000> and sign in with the administrator's address
   and password.

The session cookies are marked `Secure`, so a browser on another machine can
sign in only over HTTPS. Before giving anyone else access, put a TLS proxy in
front of the stack as described in
[`DOCUMENTATION.md` §10a](./DOCUMENTATION.md#https).

`./scripts/smoke-deploy.sh` runs these steps with throwaway values in its own
Compose project, then removes it. CI runs it on every pull request.

## Quick start

To work on the code. To install the application, see
[Install with Docker](#install-with-docker).

### Prerequisites

- Node.js >= 22.12 and npm >= 10
- MySQL 8 (or Docker for the demo stack)
- Python 3.11 with a virtual environment, for the CP-SAT optimizer
- Redis 7 (optional)

### Install

The repository is an npm-workspaces monorepo with a single root lockfile. One
install covers every workspace and compiles the shared contract package. Never
run `npm install` inside a workspace.

```bash
npm install
```

### Optimizer

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r backend/optimization-scripts/requirements.txt
```

The backend spawns `python3` from `PATH`, so start it from a shell with the
environment active. Without it, generation uses the greedy engine and flags
the result as degraded.

### Backend

```bash
cd backend
cp .env.example .env       # set DB_*, JWT_SECRET
npm run db:init            # apply schema migrations; no users, no data
npm run dev                # http://localhost:3001
```

### Frontend

```bash
cd frontend
npm start                  # http://localhost:3000, proxies /api/* to the backend
```

### Startup modes

After `npm run db:init`, choose one:

| Mode | Command | Purpose |
|---|---|---|
| Demo | `npm run db:seed:demo` | Realistic fake dataset covering every feature. Idempotent. |
| Production | `npm run db:seed:production` | Your organization, from `config.json` (step 3 of [Install with Docker](#install-with-docker)). No fake data. |

### Demo mode

Needs only Docker and the `.env` of step 1 above.

```bash
./scripts/demo.sh up       # docker stack + schema + demo seed
```

```bash
./scripts/demo.sh reset    # truncate and re-seed; the stack stays up
```

```bash
./scripts/demo.sh status   # is the stack up, is demo mode set
```

```bash
./scripts/demo.sh down     # stop the demo stack and drop its volumes
```

The demo is its own compose project (`staffscheduler-demo`), so `down` never
touches a deployment's volumes.

Login: `admin@demo.staffscheduler.local` / `demo1234`, plus seeded managers
and employees in the same domain. Demo credentials only.

In demo mode the SPA shows a sticky banner, driven by
`GET /api/v1/system/info` returning `mode: "demo"`. No demo account is ever
created outside the demo seed.

## Commands

### Backend (`cd backend`)

```bash
npm run dev                   # development server with hot reload
npm run build                 # compile TypeScript to dist/
npm start                     # run the compiled server

npm run db:init               # apply pending migrations (alias of db:migrate)
npm run db:migrate:status     # applied and pending migrations
npm run db:migrate:new -- <name>
npm run db:migrate:rollback   # roll back the most recent migration
npm run db:seed:demo
npm run db:seed:production

npm test                      # Jest suite (mocked database)
npm run test:coverage         # same, with the coverage gate
npm run test:integration      # integration suite against a real MySQL
npm run lint
npm run typecheck             # including tests and scripts
npm run deadcode              # knip
npm run deadcode:cycles       # madge
npm run deadcode:tests        # exports referenced only by tests
npm run openapi:generate      # regenerate openapi/openapi.json from the schemas

NODE_ENV=test npm run sim:run # workforce simulation over the HTTP API (needs a seeded MySQL)
npm run sim:campaign          # multi-run campaign (needs MySQL root credentials)
```

### Frontend (`cd frontend`)

```bash
npm start                     # Vite dev server
npm run build                 # production bundle
npm test                      # Jest, single pass
npm run test:coverage
npm run test:e2e              # Playwright, against a running stack
npm run lint
npm run deadcode
npm run api:generate          # regenerate the typed client from the OpenAPI spec
```

### Mobile (`cd mobile`)

```bash
REACT_APP_API_URL=https://api.example.com/api/v1 \
npm run build                 # build the SPA, copy it, sync native projects
npm run open:ios
npm run open:android
```

### Repository root

```bash
npm run audit:deps            # dependency audit gate
npm run test:scripts          # tests of the audit gate and the mobile build checks
```

### Docker

```bash
docker compose up --detach --build --wait   # build and start the production stack
docker compose stop                          # stop it; `up` starts it again
docker compose down                          # remove the containers, keep the data
./scripts/verify-in-docker.sh serve          # development servers with hot reload and demo data
```

`docker compose down --volumes` also deletes the database. The files in
`BACKUP_HOST_DIR` stay.

```bash
docker compose --profile dev up -d      # the stack plus phpMyAdmin
docker compose --profile ops up -d      # plus Prometheus, Grafana, Loki, Promtail, backups
docker compose --profile backup up -d   # plus scheduled backups only
```

Compose reads the root `.env` (start from [`.env.example`](./.env.example)) and
refuses to start without `MYSQL_ROOT_PASSWORD`, `MYSQL_PASSWORD`, `JWT_SECRET`
and `GRAFANA_ADMIN_PASSWORD`, whichever profiles are active. It passes on only
the variables listed in `.env.example`; any other has no effect on the
containers. phpMyAdmin and Grafana listen on `127.0.0.1` only.

## Configuration

The annotated list of every variable is
[`backend/.env.example`](./backend/.env.example). The minimum to boot:

```env
DB_HOST=localhost
DB_PORT=3306
DB_NAME=staff_scheduler
DB_USER=scheduler_user
DB_PASSWORD=...
JWT_SECRET=...
```

Defaults worth knowing:

| Variable | Default | Meaning |
|---|---|---|
| `JWT_EXPIRES_IN` | `15m` | access-token lifetime |
| `JWT_REFRESH_EXPIRES_IN` | `30d` | session length; the refresh token rotates on every use |
| `PASSWORD_RESET_TTL` / `INVITATION_TTL` | `1h` / `7d` | how long a password-reset and an invitation link work |
| `OPTIMIZATION_ENGINE` | `or-tools` | `or-tools` or `greedy` |
| `ESCALATION_INTERVAL_MS` | `300000` | how often overdue approval steps are escalated; `0` turns the worker off |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX_REQUESTS` | `60000` / `200` | request budget of a signed-in person, or of an address without a sign-in |
| `REDIS_ENABLED` | `true` | shared caches, SSE fan-out and the job queue; in-process fallback when Redis is unreachable |
| `CORS_ORIGIN` | `http://localhost:3000` | comma-separated allowed origins, the SPA first (append `capacitor://localhost,https://localhost` for the mobile app) |
| `SSO_SECRET_KEY` | unset | 64 hexadecimal digits (`openssl rand -hex 32`) that encrypt the client secrets of the identity providers; single sign-on needs it |

Email, push, tracing, metrics authentication and the read replica are off
until their variables are set; each is described where it is documented in
[`DOCUMENTATION.md`](./DOCUMENTATION.md).

The SPA reads its API base from `REACT_APP_API_URL` at **build time** (default
`/api/v1`, served through the dev proxy or nginx). Set it in the build
environment only when the API lives on a different origin — which the mobile
app always does, so its build requires an absolute URL (see
[`DOCUMENTATION.md` §7g](./DOCUMENTATION.md#7g-mobile-app-capacitor)).

## Project layout

```text
StaffScheduler/
├── packages/shared/        Zod schemas and domain types: the API contract
├── backend/
│   ├── src/                Express app, routes, services, optimization, observability
│   ├── db/migrations/      schema source of truth (dbmate SQL migrations)
│   ├── optimization-scripts/   Python CP-SAT solver
│   ├── openapi/            generated API contract
│   └── scripts/            migrations wrapper, seeds, OpenAPI generator, simulation
├── frontend/
│   ├── src/                pages, components, hooks, services, i18n, generated client
│   └── e2e/                Playwright specs
├── mobile/                 Capacitor wrapper (iOS, Android)
├── ops/                    Prometheus, Grafana, Loki, Promtail, nginx, backup, deploy
├── scripts/                demo-stack orchestration, dependency-audit gate
└── docker-compose*.yml     stack, scaling overlay, optional profiles
```

The internal structure of each part is in
[`DOCUMENTATION.md` §1](./DOCUMENTATION.md#1-architecture-overview).

## Testing and continuous integration

Tests are layered: unit tests against mocks, an optimizer parity suite, an
integration suite against a real MySQL, Playwright end-to-end tests, and a
backup-restore check. Every pull request must pass the four CI jobs in
[`.github/workflows/ci.yml`](./.github/workflows/ci.yml) (backend, frontend,
end-to-end and production stack), including coverage thresholds and a run of
both suites outside UTC.

The layers, the exact local gate and the rules for writing tests are in the
[contributing guide](./.github/CONTRIBUTING.md#testing).

## Documentation

| Document | Contents |
|---|---|
| [`DOCUMENTATION.md`](./DOCUMENTATION.md) | architecture, API reference, security and RBAC, scheduling engine, modules, operations, design decisions |
| [`.github/CONTRIBUTING.md`](./.github/CONTRIBUTING.md) | setup, workflow, coding standards, testing strategy, the gate every change must pass |
| [`backend/openapi/openapi.json`](./backend/openapi/openapi.json) | the API contract, served live as Swagger UI at `/api/docs` |
| [`backend/.env.example`](./backend/.env.example) | configuration variables |

Planned work is tracked only in
[GitHub Issues](https://github.com/lucaosti/StaffScheduler/issues).

## Technology stack

- **Monorepo**: npm workspaces — `backend`, `frontend`, `mobile`,
  `packages/shared`.
- **Backend**: Node.js 22, Express 5, TypeScript 5, MySQL 8 (`mysql2`) with
  dbmate migrations, Redis (`ioredis`), BullMQ, JWT, bcrypt, Zod, Winston,
  nodemailer, Jest, Supertest.
- **Frontend**: React 18, React Router 6, TanStack Query, React Hook Form with
  the Zod resolver, react-i18next, Bootstrap 5, Vite, Jest, React Testing
  Library, Playwright.
- **Mobile**: Capacitor 8.
- **Optimizer**: Python, Google OR-Tools CP-SAT; TypeScript greedy engine.
- **Operations**: Docker Compose, GitHub Actions, Prometheus, OpenTelemetry,
  Grafana, Loki.

## Contributing, security, license

- Contributions are welcome. The [contributing guide](./.github/CONTRIBUTING.md)
  goes from a clone to a merged pull request. To begin, pick a
  [good first issue](https://github.com/lucaosti/StaffScheduler/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
- What each version will contain: the
  [milestones](https://github.com/lucaosti/StaffScheduler/milestones?direction=asc&sort=title).
- Security: report vulnerabilities privately, as described in
  [`DOCUMENTATION.md` §15](./DOCUMENTATION.md#15-security-policy). Do not open
  a public issue.
- License: MIT — see [`LICENSE`](./LICENSE).
- Author: Luca Ostinelli — [@lucaosti](https://github.com/lucaosti).
