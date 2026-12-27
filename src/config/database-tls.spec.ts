import { databaseTls } from './database-tls';

describe('database TLS policy', () => {
  const url = 'postgresql://demo:synthetic@db.example.invalid/schedula';
  it('uses strict TLS for provider require URLs and preserves unrelated options', () => {
    const result = databaseTls(
      url + '?sslmode=require&application_name=schedula',
    );
    expect(result.ssl).toEqual({ rejectUnauthorized: true });
    expect(new URL(result.url!).searchParams.get('sslmode')).toBe(
      'verify-full',
    );
    expect(new URL(result.url!).searchParams.get('application_name')).toBe(
      'schedula',
    );
  });
  it('turns on verified TLS when DB_SSL is true (URL or separate host)', () => {
    expect(databaseTls(url, 'true').ssl).toEqual({ rejectUnauthorized: true });
    expect(databaseTls(undefined, 'true').ssl).toEqual({
      rejectUnauthorized: true,
    });
  });
  it('keeps local plaintext connection support explicitly disabled', () => {
    expect(databaseTls(url, 'false').ssl).toBe(false);
    expect(databaseTls(undefined, 'false').ssl).toBe(false);
  });
  it('refuses contradictory TLS flags and insecure URL modes by default', () => {
    expect(() => databaseTls(url + '?sslmode=disable', 'true')).toThrow(
      'Conflicting',
    );
    expect(() => databaseTls(url + '?sslmode=require', 'false')).toThrow(
      'Conflicting',
    );
    expect(() => databaseTls(url + '?sslmode=no-verify')).toThrow(
      'certificate verification',
    );
  });
  it('normalizes libpq compatibility flags so require cannot weaken verification', () => {
    const result = databaseTls(url + '?sslmode=require&uselibpqcompat=true');
    expect(new URL(result.url!).searchParams.has('uselibpqcompat')).toBe(false);
    expect(new URL(result.url!).searchParams.get('sslmode')).toBe(
      'verify-full',
    );
  });
  it('allows the documented explicit development-only verification opt-out', () => {
    const result = databaseTls(url + '?sslmode=require', 'true', 'false');
    expect(result.ssl).toEqual({ rejectUnauthorized: false });
    expect(new URL(result.url!).searchParams.get('sslmode')).toBe('no-verify');
  });
});
