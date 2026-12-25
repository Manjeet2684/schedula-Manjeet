# Schedula — Doctor & Patient Appointment Scheduling API

A NestJS backend for clinic availability and appointment booking, developed during the PearlThoughts backend internship. It combines JWT role-based access with PostgreSQL-backed scheduling, where booking correctness matters more than simply exposing CRUD routes.

**TypeScript · NestJS · PostgreSQL · TypeORM · JWT · Jest**

[Architecture](#architecture) · [Run locally](#quick-start) · [API](#api-overview) · [Verification](#verification) · [Limits](#scope--limitations)

## What it does

| Feature | Implementation |
| --- | --- |
| Authentication | Bcrypt password hashes, signed JWTs, doctor/patient role guards |
| Doctor & patient onboarding | Role-specific profile creation, reading and updates |
| Availability | Weekly recurring windows plus date-specific overrides (including closures) |
| STREAM | Fixed-duration slots with optional buffers, materialized as unique database rows |
| WAVE | Capacity-based daily window and sequential queue tokens |
| Appointment lifecycle | Book, list, cancel or reschedule; patient ownership checks and a 30-minute cutoff |
| Recovery from conflicts | Reschedule suggestions for a later open STREAM slot or WAVE date |

### Engineering focus: competing booking requests

Schedula uses PostgreSQL rather than an in-memory availability flag as the booking source of truth.

- **STREAM:** unique doctor/date/time-window rows; concurrent materialization uses conflict-safe inserts. Both booking routes lock the persisted slot row before changing its state and inserting an appointment. A partial unique index also prevents two active appointments referencing the same slot.
- **WAVE:** bookings lock the doctor's scheduling configuration before counting existing appointments and allocating tokens. Capacity is read from the locked row, not from a stale pre-transaction snapshot. A unique index protects WAVE token numbers.
- **Cancel/reschedule:** writes occur inside database transactions, and cancellation releases a linked STREAM slot. Rescheduling to an unavailable target can return HTTP 409 with a suggested alternative.

These mechanisms protect the tested, stable-schedule booking cases; they do not establish correctness for every possible concurrent schedule edit or operational failure.

## Architecture

```mermaid
flowchart LR
  Client[Doctor / patient client] -->|HTTP + Bearer JWT| API[NestJS controllers]
  API --> Auth[JWT and role guards]
  API --> Profiles[Doctor / patient profiles]
  API --> Availability[Availability service]
  API --> Schedule[Scheduling service]
  API --> Booking[Appointment service]
  Schedule --> Availability
  Booking --> Availability
  Profiles --> DB[(PostgreSQL)]
  Auth --> DB
  Availability --> DB
  Schedule -->|Transactions / row locks| DB
  Booking -->|Transactions / row locks| DB
```

```mermaid
sequenceDiagram
  participant P as Patient request
  participant A as Appointment service
  participant D as PostgreSQL
  P->>A: Book persisted STREAM slot
  A->>D: BEGIN; SELECT slot FOR UPDATE
  alt Slot free and request matches
    A->>D: Mark booked + insert appointment
    A->>D: COMMIT
    A-->>P: 201 Created
  else Already booked / invalid request
    A->>D: ROLLBACK
    A-->>P: 400 or 409
  end
```

[Database ER diagram](docs/ER_DIAGRAM.md) · [Original scheduling flow](docs/SCHEDULING_FLOWCHART.md) · [Appointment flow](docs/APPOINTMENT_FLOW.md)

## Quick start

### Option A — API and PostgreSQL in Docker Compose

Prerequisites: Docker with Compose, Git and a way to generate a random signing secret.

```bash
git clone https://github.com/Manjeet2684/schedula-Manjeet.git
cd schedula-Manjeet
cp .env.example .env
# Generate a unique JWT secret, then paste it into JWT_SECRET in .env:
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
docker compose up --build
```

On PowerShell, replace `cp .env.example .env` with `Copy-Item .env.example .env`. If Node.js is not installed locally, generate the secret with another secure random generator.

The API listens on `http://localhost:3000` by default; the database is bound to the local loopback interface. TypeORM applies the committed migrations on startup (`synchronize: false`).

```bash
curl http://localhost:3000/
# Hello World! (the retained basic smoke endpoint)
```

Stop the stack without deleting its database: `docker compose down`. Do not use `-v` unless you intend to erase the local demo volume.

### Option B — Run the API locally

Prerequisites: Node.js 24, npm, PostgreSQL 16 (or Docker Compose running only the DB).

1. Create `.env` from [`.env.example`](.env.example), fill `JWT_SECRET`, and set a valid local PostgreSQL connection. Generate a unique signing secret as shown above.
2. Start PostgreSQL locally or run `docker compose up -d db`.
3. Install locked dependencies and start the API:

```bash
npm ci
npm run start:dev
```

### Environment

| Name | Purpose |
| --- | --- |
| `DATABASE_URL` | Optional connection URI, takes precedence over individual DB fields |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASS`, `DB_NAME` | Individual database settings |
| `DB_SSL` | Enable TLS with `true` when required by your database |
| `DB_SSL_REJECT_UNAUTHORIZED` | TLS certificate verification defaults to true; set false only for explicitly controlled development environments |
| `JWT_SECRET` | Required secret; use a unique high-entropy value |
| `CORS_ORIGINS` | Comma-separated trusted frontend origins. Production disables cross-origin access when empty |
| `PORT`, `TZ` | API port and process time zone (Compose defaults to UTC) |

The example database credentials are local-demo values. Never commit real database credentials, signing keys, or patient information. Database TLS verification is now enabled by default when TLS is requested; verify the CA setup before deploying to a hosted database. Date/time behavior uses the server's local timezone, so choose `TZ` explicitly in deployments.

## API overview

All paths are relative to the API base URL. Protected endpoints require `Authorization: Bearer <token>`.

| Method & path | Access | Purpose |
| --- | --- | --- |
| POST `/auth/signup`, `/auth/login` | Public | Register or authenticate |
| POST/GET/PATCH `/doctor/profile` | Doctor | Manage own profile |
| POST/GET/PATCH `/patient/profile` | Patient | Manage own profile |
| POST/GET `/doctor/availability` | Doctor | Create/list recurring windows |
| PATCH/DELETE `/doctor/availability/:id` | Doctor | Update/remove recurring window |
| POST `/doctor/availability/override` | Doctor | Set one date's availability |
| GET `/doctor/availability/date?date=YYYY-MM-DD` | Doctor | Effective windows |
| POST/GET `/doctor/schedule-config` | Doctor | Configure STREAM or WAVE |
| GET `/patient/appointments/slots?doctorId=UUID&date=YYYY-MM-DD` | Public | Discover slots/window |
| POST `/patient/appointments/book` | Patient | Book a STREAM time or WAVE token |
| POST `/appointment` | Patient | Book a persisted STREAM slot by ID |
| GET `/appointment/my` | Patient | Own appointments |
| PATCH `/appointment/:id/cancel` | Patient | Cancel an owned appointment |
| PATCH `/appointment/:id/reschedule` | Patient | Reschedule an owned appointment |
| GET `/doctor/appointments` | Doctor | Own clinic bookings |

Start with the [API walkthrough](docs/API_WALKTHROUGH.md) for a sequence of signup, profile, availability, booking and cancellation requests. Existing [Postman examples](docs/appointment-apis.postman_collection.json) and [rescheduling examples](Rescheduling.postman_collection.json) are also available; update their dates before running.

## Verification

```bash
npm run build
npm test -- --runInBand
# Requires a reachable test PostgreSQL database and JWT_SECRET:
npm run test:e2e -- --runInBand
# Requires explicit SCHEDULA_TEST_DATABASE_URL pointing to a dedicated local *_test database:
npm run test:postgres
```

The PostgreSQL suite provisions uniquely identified synthetic accounts, uses the actual HTTP routes and real migrations, and cleans up only those accounts. It rejects external hosts and non-test database names rather than falling back to a potentially live database.

| Coverage | Evidence |
| --- | --- |
| Existing unit tests | Appointment lifecycle, role ownership, cutoff and suggestions using mocks |
| Existing e2e tests | Application smoke endpoint and lightweight reschedule routing |
| Real PostgreSQL integration | Parallel first-time slot materialization, cross-route double booking, cancellation/rebooking, WAVE capacity and token allocation, concurrent configuration update, duplicate WAVE reschedule |
| CI | [GitHub Actions workflow](.github/workflows/ci.yml) runs build, unit, e2e and PostgreSQL suites |

**Recorded local verification:** 24 unit + 3 e2e + 5 PostgreSQL tests passed (32 total); the walkthrough also successfully booked and cancelled a synthetic appointment. See [the verification guide](docs/VERIFICATION.md). The mock suite is useful for business logic but is not counted as proof of database locking. Docker image and hosted CI are not covered by this local result.

## Repository map

```text
src/
  auth/             JWT, signup/login, role guards
  doctor/ patient/  Role-specific profiles
  availability/     Weekly windows and date overrides
  scheduling/       STREAM generation and WAVE capacity
  appointment/      Booking lifecycle and suggestions
  appointments/     Persisted appointment entity
  slots/            Persisted STREAM slot entity
  migrations/       Versioned PostgreSQL schema
test/               HTTP/e2e + real PostgreSQL integration
docs/               Architecture and API walkthroughs
```

## Scope & limitations

- This is an internship backend, not a production healthcare product. It does not include a patient-facing frontend, verified clinical identities, notifications, payments, compliance certification, or deployed availability guarantees.
- Signups allow self-selection of the doctor role for demonstration purposes. A real service would require clinician verification, least-privilege provisioning, rate limits, audit logging and operational controls.
- STREAM and WAVE select from stored availability, but changes to schedule mode, windows, duration or capacity while existing appointments are present require a separate consistency policy. In particular, the slot-ID endpoint does not revalidate all current availability windows.
- Concurrent reschedules, live schedule edits and database deadlock recovery have not been exhaustively validated; the automated suite covers the stated scenarios rather than all possible interleavings.
- WAVE represents a daily capacity window, not discrete appointments in every separate availability interval. Dates and times have no per-user timezone conversion.
- No production performance or uptime measurements are claimed.

Built as part of the PearlThoughts backend internship. The original day-by-day design notes remain in `docs/` for context.
