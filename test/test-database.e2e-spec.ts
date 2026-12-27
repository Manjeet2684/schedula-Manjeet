import { configureTestDatabase } from './test-database';

describe('database test isolation guard', () => {
  const original = { ...process.env };
  afterEach(() => {
    for (const key of [
      'SCHEDULA_TEST_DATABASE_URL',
      'DATABASE_URL',
      'DB_SSL',
      'JWT_SECRET',
    ]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });

  it('refuses missing explicit test URL even when DATABASE_URL is configured', () => {
    delete process.env.SCHEDULA_TEST_DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://remote.example.invalid/production';
    expect(() => configureTestDatabase()).toThrow('SCHEDULA_TEST_DATABASE_URL');
    expect(process.env.DATABASE_URL).toContain('remote.example.invalid');
  });

  it.each([
    'postgresql://remote.example.invalid/schedula_test',
    'postgresql://localhost/schedula',
    'postgresql://localhost/schedula_test?host=remote.example.invalid',
    'postgresql://localhost/schedula_test#fragment',
  ])('refuses unsafe test URL %s', (url) => {
    process.env.SCHEDULA_TEST_DATABASE_URL = url;
    expect(() => configureTestDatabase()).toThrow('local *_test');
  });

  it('uses an explicitly isolated local test database instead of app credentials', () => {
    process.env.SCHEDULA_TEST_DATABASE_URL =
      'postgresql://127.0.0.1:55432/schedula_test';
    process.env.DATABASE_URL = 'postgresql://remote.example.invalid/production';
    expect(configureTestDatabase()).toBe(
      process.env.SCHEDULA_TEST_DATABASE_URL,
    );
    expect(process.env.DATABASE_URL).toBe(
      process.env.SCHEDULA_TEST_DATABASE_URL,
    );
    expect(process.env.DB_SSL).toBe('false');
  });
});
