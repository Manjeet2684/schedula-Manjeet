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

Both database-dependent suites require `SCHEDULA_TEST_DATABASE_URL`, validate loopback hostname and a dedicated `*_test` database name, and reject URL query parameters/fragments. They explicitly overwrite the app database URL and use disposable JWT credentials before Nest starts. The test suite starts the application with committed migrations, invokes the real HTTP API, inspects stored rows, and removes its unique fixture users afterward.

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
| Cached STREAM slot after closure or recurring window deletion | 400, no new booking; failed reschedule preserves the original slot |
| Availability changes while a booking waits on doctor row | Wait observed with `pg_blocking_pids`; new availability is re-read before reservation |
| Duration/mode changes with existing appointments | Old grid IDs rejected; active intervals block overlaps across both APIs and modes |
| Stale legacy booking after mode switch | 409 for a stale mode hint or mismatched cached time range; valid WAVE booking still works |
| Former WAVE booking/reschedule deadlock | Deliberately hold an appointment row; booking waits there and reschedule waits on the doctor's row; both eventually succeed without 500 |

These are correctness checks on synthetic fixtures, not production benchmarks. Lock-wait tests identify the blocking backend using PostgreSQL's `pg_blocking_pids` rather than arbitrary sleeps.

## Compose HTTP smoke

CI builds and starts the complete API/PostgreSQL Compose stack on separate local ports, runs the real HTTP workflow in `scripts/smoke-test.mjs` and removes the disposable stack and volume. It checks signup/login, profiles, booking/cancel, closure rejection and configured/unlisted production CORS origins. Never run the script against a real clinic instance.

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

## Follow-up verification record — 28 December 2026

| Check | Result |
| --- | --- |
| TypeScript/Nest build | Passed |
| Unit tests (including TLS policy) | 30 passed |
| E2E tests (including DB isolation guard) | 9 passed |
| Real PostgreSQL 16.16 tests | 11 passed |
| PostgreSQL TLS handshake (local disposable cluster) | Untrusted self-signed cert rejected; explicitly trusted CA accepted |
| Compiled server HTTP smoke with TLS-enabled DB and production CORS | Passed |

**50 Jest tests passed** in the final local suite. The two critical issues discovered during review (stale slot booking and WAVE booking/rescheduling deadlock) now have passing real PostgreSQL regression cases. The CI workflow also exercises an actual Compose stack; check the GitHub Actions run for its hosted outcome. No real deployment or patient database was used.
