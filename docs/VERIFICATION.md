# Verification guide

Use a fresh, dedicated local PostgreSQL database whose name ends in `_test`. Do not run test suites against a real clinic database. In CI a PostgreSQL 16 service is created automatically.

## Local PostgreSQL tests

With Docker available, create a disposable test database on a different host port from the app:

```bash
docker run --rm -d --name schedula-test-db -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=schedula -e POSTGRES_PASSWORD=test-only-password \
  -e POSTGRES_DB=schedula_test postgres:16
# Wait for readiness before running the tests:
docker exec schedula-test-db pg_isready -U schedula -d schedula_test
```

Bash environment:

```bash
export DATABASE_URL=postgresql://schedula:test-only-password@localhost:55432/schedula_test
export SCHEDULA_TEST_DATABASE_URL="$DATABASE_URL"
export JWT_SECRET=disposable-local-test-secret
export DB_SSL=false
export TZ=UTC
npm ci
npm run build
npm test -- --runInBand
npm run test:e2e -- --runInBand
npm run test:postgres
docker stop schedula-test-db
```

PowerShell: set environment variables with `$env:DATABASE_URL = "..."` (and likewise for the other variables); the npm commands are the same.

The existing e2e smoke test uses `DATABASE_URL`; the new PostgreSQL suite requires `SCHEDULA_TEST_DATABASE_URL` and validates the local hostname and test database name. The test suite starts the application with committed migrations, invokes the real HTTP API, inspects stored rows, and removes its unique fixture users afterward.

## Concurrency and ownership cases

| Scenario | Expected evidence |
| --- | --- |
| Eight simultaneous initial slot listings | All requests return matching slot IDs; one database row per generated window |
| Competing bookings through both STREAM API paths | One 201, one rejection, one active appointment linked to that slot |
| Authentication and patient ownership | Unauthenticated booking denied; doctor cannot book as patient; non-owner cannot cancel |
| Cancel and rebook | Slot becomes free, then can be booked again |
| Four WAVE requests against capacity two | Two accepted, two conflicts; stored tokens 1 and 2 |
| Concurrent configuration update | Wait for a real PostgreSQL lock before reducing capacity; pending booking rejects against the new capacity |
| Reschedule to an existing WAVE booking date | 409, original appointment remains unchanged |

These are correctness checks on synthetic fixtures, not production benchmarks. Docker/Compose is a proposed reproducible setup; the test suite can also run against a standalone PostgreSQL server with the required extension support.

## Local verification record — 25 December 2026

The proposed improvement branch was verified with Node.js 24.24.0, npm 11.21.3 and a standalone PostgreSQL 16.16 test cluster:

| Check | Result |
| --- | --- |
| Dependency installation (lockfile) and TypeScript/Nest build | Passed |
| Existing unit suite | 24 passed |
| Existing e2e suite | 3 passed |
| Real PostgreSQL suite | 5 passed |
| API walkthrough against compiled server | Booked then cancelled successfully |
| Production CORS check | Configured origin allowed, unlisted origin had no CORS header |

Total: **32 Jest tests passed**. These are local results; Docker image build and hosted CI must be verified separately.
