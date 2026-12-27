import { randomUUID } from 'node:crypto';

/** Fail closed before Nest can connect or run migrations. No app/.env fallback. */
export function configureTestDatabase(): string {
  const raw = process.env.SCHEDULA_TEST_DATABASE_URL;
  if (!raw)
    throw new Error(
      'Set SCHEDULA_TEST_DATABASE_URL to a dedicated local *_test database',
    );
  const url = new URL(raw);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/[A-Za-z0-9_]+_test$/.test(url.pathname) ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Tests require an explicit local *_test PostgreSQL URL with no query parameters or fragment',
    );
  }
  process.env.DATABASE_URL = raw;
  process.env.DB_SSL = 'false';
  process.env.JWT_SECRET = randomUUID() + randomUUID();
  return raw;
}
