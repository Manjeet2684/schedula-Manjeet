# Schedula — Doctor & Patient Appointment Scheduling API

**A NestJS and PostgreSQL backend for booking appointments without losing scheduling consistency.** Built during the PearlThoughts backend internship, Schedula supports recurring availability, date-specific overrides, two booking strategies and a complete appointment lifecycle.

[![Main branch CI](https://github.com/Manjeet2684/schedula-Manjeet/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Manjeet2684/schedula-Manjeet/actions/workflows/ci.yml)

`TypeScript` · `NestJS` · `PostgreSQL` · `TypeORM` · `JWT` · `Jest` · `Docker`

[Quick start](#quick-start) · [Architecture](#architecture) · [Database design](#database-design) · [API reference](#api-reference) · [Testing](#testing-and-verification)

## What Schedula does

- **Doctor:** create a profile, define weekly availability, override dates or close availability, configure a booking strategy, and view appointments.
- **Patient:** create a profile, browse a doctor's open slots, book, cancel and reschedule appointments.
- **Backend:** authenticate users with JWTs and role guards, validate current availability inside PostgreSQL transactions, and enforce patient ownership and booking constraints.

### Two scheduling strategies

![STREAM: four fixed slots with one booked; WAVE: a shared window with three queue tokens and one available place. Illustrative example.](docs/assets/scheduling-modes.png)

| | STREAM | WAVE |
| --- | --- | --- |
| Booking unit | Exact start/end interval | Daily capacity window |
| Configuration | Slot duration and optional buffer | Maximum patient capacity |
| Stored booking | Linked to a persisted slot | Sequential token, no slot ID |
| Conflict control | Slot uniqueness and active overlaps | Capacity, duplicate-patient checks and unique tokens |

*The diagram uses illustrative data, not a deployed frontend or real patient records.*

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

The controllers expose the REST API, guards authenticate and authorize requests, and the services enforce availability and appointment rules. TypeORM persists data in PostgreSQL through versioned migrations.

## Database design

[![Implemented ER diagram of all eight domain tables, showing users, doctors, patients, availability, schedule configuration, slots and appointments with their primary and foreign keys.](docs/assets/implemented-erd.png)](docs/assets/implemented-erd.png)

*Click to enlarge. This ER diagram reflects the current TypeORM entities and PostgreSQL migrations, not the initial conceptual design. Selected columns are shown.*

- **Identity:** one user may have a doctor or patient profile according to their role; profile foreign keys are unique.
- **Availability:** each doctor can define multiple weekly windows and date-specific overrides, plus one optional scheduling configuration.
- **Booking:** appointments belong to a doctor and patient. STREAM appointments link to slots; WAVE appointments use a token instead.
- **Integrity:** unique doctor/date/interval slots, one active appointment per non-null slot, and unique WAVE tokens per doctor/date. Cancelled appointment history can retain a slot reference.

[Schema relationships and constraints](docs/IMPLEMENTED_ER_DIAGRAM.md) · [TypeORM migrations](src/migrations)

## Booking correctness

### How a STREAM booking works

![Booking sequence: patient requests a slot, service locks the doctor row, reads current configuration and availability, locks the slot, checks active bookings, and either commits with HTTP 201 or rolls back on rejection.](docs/assets/stream-booking.png)

This describes the persisted-slot route, `POST /appointment`. The current configuration and slot state are read within the same transaction; the service commits only after all checks pass.

| Scenario | How the backend handles it |
| --- | --- |
| Two patients request the same slot | Doctor-first transaction locking; slot row locking; one active appointment per slot |
| Doctor closes availability after a slot is listed | Re-read current configuration and availability inside the transaction; reject stale requests |
| Duration or scheduling mode changes | Preserve existing booked appointments and reject new conflicting intervals |
| WAVE capacity is reached | Read the current capacity under a lock, check active count and allocate a unique token |
| Patient cancels or reschedules | Enforce ownership and 30-minute cutoff, release or change a linked slot atomically |
| Reschedule conflict | Suggest a later candidate when available; suggestions do not reserve inventory |

Every scheduling mutation acquires the same doctor row first. This avoids the tested booking/reschedule lock-order deadlock while allowing different doctors to be processed independently. It does trade same-doctor concurrency for correctness. Direct database writes outside the locking protocol and untested interleavings are not covered by this guarantee.

## Quick start

**Option A — Docker Compose (recommended for a local demo)**

Prerequisites: Git, Docker with Compose, and Node.js (or another secure random generator).

```bash
git clone https://github.com/Manjeet2684/schedula-Manjeet.git
cd schedula-Manjeet
cp .env.example .env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Paste the generated value into `JWT_SECRET` in `.env`, then start the stack:

```bash
docker compose up --build
curl http://localhost:3000/
```

Expected default smoke response: `Hello World!`

On Windows PowerShell, use `Copy-Item .env.example .env` and `curl.exe http://localhost:3000/`. The Compose database and API ports bind to loopback. Migrations run on application startup; `synchronize: false` is retained.

Stop with `docker compose down`. Avoid `-v` unless you intend to delete the demo database.

<details>
<summary><strong>Option B — Run the API directly with Node.js</strong></summary>

Use Node.js 24, npm and PostgreSQL 16. Create `.env` from [`.env.example`](.env.example), set a new `JWT_SECRET` and point to a local PostgreSQL database. If Docker is available, start only the database:

```bash
docker compose up -d db
npm ci
npm run start:dev
```

Run the [local API walkthrough](docs/API_WALKTHROUGH.md) against a disposable instance to register a synthetic doctor and patient, configure availability, book and cancel an appointment.

</details>

<details>
<summary><strong>Environment and deployment configuration</strong></summary>

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Optional PostgreSQL URI; takes precedence over individual DB fields |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASS`, `DB_NAME` | Local database configuration |
| `DB_SSL`, `DB_SSL_REJECT_UNAUTHORIZED` | TLS configuration; certificate verification defaults to true |
| `JWT_SECRET` | Required unique, high-entropy signing secret |
| `CORS_ORIGINS` | Comma-separated trusted browser origins; production disables cross-origin access when empty |
| `PORT`, `TZ` | API port and process timezone (Compose defaults to UTC) |

Never commit real credentials or patient information. TLS provider URLs with `sslmode=require` are normalized to `verify-full`; conflicting URL and `DB_SSL` flags fail clearly. Provide the trusted CA (for example via the provider's `sslrootcert` or `NODE_EXTRA_CA_CERTS`) and configure the frontend origin allowlist before deployment. The actual hosted configuration has not been verified. Choose an explicit server timezone.

</details>

## API reference

Protected routes require `Authorization: Bearer <token>`. Base URL: `http://localhost:3000` for the default local setup.

| Area | Method and path | Access |
| --- | --- | --- |
| Authentication | POST `/auth/signup`, `/auth/login` | Public |
| Doctor profile | POST, GET, PATCH `/doctor/profile` | Doctor |
| Patient profile | POST, GET, PATCH `/patient/profile` | Patient |
| Weekly availability | POST, GET `/doctor/availability` | Doctor |
| Manage window | PATCH, DELETE `/doctor/availability/:id` | Doctor |
| Date override | POST `/doctor/availability/override` | Doctor |
| Effective windows | GET `/doctor/availability/date?date=YYYY-MM-DD` | Doctor |
| Schedule configuration | POST, GET `/doctor/schedule-config` | Doctor |
| Browse | GET `/patient/appointments/slots?doctorId=UUID&date=YYYY-MM-DD` | Public |
| Book STREAM or WAVE | POST `/patient/appointments/book` | Patient |
| Book persisted slot | POST `/appointment` | Patient |
| My appointments | GET `/appointment/my` | Patient |
| Cancellation | PATCH `/appointment/:id/cancel` | Patient |
| Rescheduling | PATCH `/appointment/:id/reschedule` | Patient |
| Clinic appointments | GET `/doctor/appointments` | Doctor |

[Runnable API walkthrough](docs/API_WALKTHROUGH.md) · [Appointment Postman collection](docs/appointment-apis.postman_collection.json) · [Rescheduling examples](Rescheduling.postman_collection.json). Update example dates before running.

## Testing and verification

The last verified application merge passed **50 Jest tests** and a real Docker Compose API/database smoke test.

| Suite | Recorded result | Focus |
| --- | ---: | --- |
| Unit | 30 passed | Lifecycle rules, ownership, cutoff, suggestions, TLS |
| E2E | 9 passed | HTTP smoke, routing and test database URL safety |
| PostgreSQL integration | 11 passed | Booking contention, stale slot rejection, WAVE capacity, configuration changes and lock interleavings |

[Successful main-branch CI run](https://github.com/Manjeet2684/schedula-Manjeet/actions/runs/52163505270) · [Verification guide](docs/VERIFICATION.md)

```bash
npm run build
npm test -- --runInBand
# First configure a disposable local *_test database as described in the guide.
npm run test:e2e -- --runInBand
npm run test:postgres
```

The database-dependent suites require an explicit loopback `SCHEDULA_TEST_DATABASE_URL` naming a dedicated `*_test` database; they reject query strings and fragments and never fall back to application credentials. Use the verification guide for the complete setup. The CI workflow also starts a disposable Compose stack, tests actual HTTP requests and cleans up its own containers and volume.

## Project structure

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
test/               HTTP/e2e and PostgreSQL integration
docs/               Diagrams, API walkthrough and verification
```

## Scope and limitations

This is an internship backend and portfolio demonstration, not a production healthcare system.

- No patient-facing UI, notifications, payments, verified clinician onboarding, compliance certification or production performance/uptime claims.
- Public role selection is for demo use; a deployed clinical system needs clinician verification, rate limits, audit logging and operational controls.
- Existing bookings remain after schedule changes. Historical slot identities are retained, but obsolete slots cannot be booked. Lowering WAVE capacity below active bookings prevents further booking until space is available.
- WAVE is a daily capacity window, not an exact appointment in each separate availability interval. Server-local dates and times have no per-user timezone conversion.
- The regression tests demonstrate the reproduced cases, not every interleaving; there is no generic deadlock retry or production load test.

### Original design history

The original internship documentation is retained separately: [Day 1 conceptual ERD](docs/ER_DIAGRAM.md), [original ERD draft](ERD.md), [scheduling flow](docs/SCHEDULING_FLOWCHART.md) and [appointment flow](docs/APPOINTMENT_FLOW.md). Some early proposed entities were never implemented; refer to the current [database design](#database-design) above for the actual schema.
