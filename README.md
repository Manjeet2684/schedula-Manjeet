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

- **One lock order:** every scheduling mutation (availability/configuration edits, slot generation, booking, cancellation and rescheduling) first locks the same doctor row. Operations then use the transaction's manager for current config, availability and booking reads. This serializes conflicting work for a doctor without locking unrelated doctors.
- **STREAM:** both booking APIs and reschedules validate the requested interval against the current slot grid, including closures and configuration changes. Existing active appointments block overlapping intervals even if a new grid has different slot IDs. A unique slot key and an active-appointment partial unique index provide additional database guards.
- **WAVE:** configuration and capacity are read after locking; date-level capacity, duplicate patient booking and sequential token allocation are checked inside the same transaction. Existing STREAM appointments prevent conflicting WAVE bookings.
- **Cancel/reschedule:** cancellation releases a linked STREAM slot. Reschedule suggestions are checked against current availability and occupancy; suggestions do not reserve inventory.

**Schedule-edit policy:** existing confirmed appointments are preserved (not silently moved/cancelled). New bookings must match the latest configuration and cannot overlap preserved appointments from another grid or mode. Lowering WAVE capacity below the existing count stops new bookings until capacity is available. The slot listing marks overlapping intervals unavailable even when the newly materialized row itself has no booking. Clients of the time-based booking route can send an optional `schedulingType` hint to reject stale mode changes; supplied WAVE times must match the current wave window.

These mechanisms address the tested lock interleavings and stale-slot scenarios; they are not a proof against every database or operational failure.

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
| `DB_SSL` | Enable/disable TLS explicitly; when unset, a TLS-enabled provider URL is honored |
| `DB_SSL_REJECT_UNAUTHORIZED` | TLS certificate verification defaults to true; set false only for explicitly controlled development environments |
| `JWT_SECRET` | Required secret; use a unique high-entropy value |
| `CORS_ORIGINS` | Comma-separated trusted frontend origins. Production disables cross-origin access when empty |
| `PORT`, `TZ` | API port and process time zone (Compose defaults to UTC) |

The example database credentials are local-demo values. Never commit real database credentials, signing keys, or patient information. Database TLS verification defaults to strict certificate and hostname checking. Provider `sslmode=require` URLs are normalized to `verify-full`; conflicting URL and `DB_SSL` values fail clearly rather than silently disabling TLS. Use a trusted CA (for example the provider's `sslrootcert` or `NODE_EXTRA_CA_CERTS`) and explicitly configure the browser origin allowlist before deploying. Existing hosted credentials and configuration have not been tested against the live deployment. Date/time behavior uses the server's local timezone, so choose `TZ` explicitly in deployments.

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
# Both database-dependent suites require explicit SCHEDULA_TEST_DATABASE_URL
# pointing to a dedicated local *_test database:
npm run test:e2e -- --runInBand
npm run test:postgres
```

The PostgreSQL suite provisions uniquely identified synthetic accounts, uses the actual HTTP routes and real migrations, and cleans up only those accounts. Both database-dependent suites fail closed unless an explicit loopback PostgreSQL URL names a dedicated `*_test` database, without query strings or fragments. They never fall back to application credentials.

| Coverage | Evidence |
| --- | --- |
| Unit tests | Appointment lifecycle, role ownership, cutoff, suggestions and TLS configuration policy |
| E2E tests | Application smoke endpoint, lightweight reschedule routing and fail-closed database URL guard |
| Real PostgreSQL integration | Parallel first-time slot materialization, cross-route double booking, cancellation/rebooking, WAVE capacity and token allocation, concurrent configuration update, duplicate WAVE reschedule, stale slot after closure, overlapping bookings after grid/mode change, lock-wait availability change, removed recurring window and the reproduced WAVE deadlock interleaving |
| CI | [GitHub Actions workflow](.github/workflows/ci.yml) runs build, unit, e2e and PostgreSQL suites, then starts and tests an isolated Docker Compose stack |

**Recorded follow-up verification:** 30 unit + 9 e2e + 11 PostgreSQL tests passed (50 total), plus the local PostgreSQL TLS handshake and compiled-server HTTP smoke checks. For reproducible verification commands and test scenarios see [the verification guide](docs/VERIFICATION.md). The mock suite is useful for business logic but is not counted as proof of database locking.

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
- The schedule-edit policy preserves existing reservations. Slots no longer on the current grid are retained as historical identities rather than deleted; stale IDs cannot be used for new bookings. The per-doctor lock intentionally trades some same-doctor throughput for correctness. Direct database writes that bypass the API locking protocol are outside the guarantee.
- The reproduced WAVE deadlock and schedule-edit races have regression coverage, not an exhaustive proof of every interleaving. There is no generic automatic deadlock retry or production load test.
- WAVE represents a daily capacity window, not discrete appointments in every separate availability interval. Dates and times have no per-user timezone conversion.
- No production performance or uptime measurements are claimed.

Built as part of the PearlThoughts backend internship. The original day-by-day design notes remain in `docs/` for context.
