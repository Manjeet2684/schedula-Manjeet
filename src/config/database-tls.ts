/**
 * node-postgres parses connection-string SSL flags after explicit SSL options.
 * Normalize once so a provider URL cannot silently override certificate policy.
 */
export function databaseTls(
  rawUrl?: string,
  requestedSsl?: string,
  rejectUnauthorized = 'true',
): { url?: string; ssl: false | { rejectUnauthorized: boolean } } {
  if (requestedSsl !== undefined && !['true', 'false'].includes(requestedSsl)) {
    throw new Error('DB_SSL must be true or false');
  }
  if (!['true', 'false'].includes(rejectUnauthorized)) {
    throw new Error('DB_SSL_REJECT_UNAUTHORIZED must be true or false');
  }
  const url = rawUrl ? new URL(rawUrl) : undefined;
  const mode = url?.searchParams.get('sslmode');
  const rawSsl = url?.searchParams.get('ssl');
  if (
    mode &&
    ![
      'disable',
      'prefer',
      'require',
      'verify-ca',
      'verify-full',
      'no-verify',
    ].includes(mode)
  ) {
    throw new Error('Unsupported DATABASE_URL sslmode');
  }
  if (rawSsl && !['true', 'false', 'no-verify', '1', '0'].includes(rawSsl)) {
    throw new Error('Unsupported DATABASE_URL ssl option');
  }
  const urlDisables =
    mode === 'disable' || rawSsl === 'false' || rawSsl === '0';
  const urlEnables =
    (!!mode && mode !== 'disable') ||
    ['true', 'no-verify', '1'].includes(rawSsl ?? '') ||
    ['sslcert', 'sslkey', 'sslrootcert'].some((key) =>
      url?.searchParams.has(key),
    ) ||
    url?.searchParams.get('sslnegotiation') === 'direct';
  if (
    (urlDisables && (urlEnables || requestedSsl === 'true')) ||
    (urlEnables && requestedSsl === 'false')
  ) {
    throw new Error(
      'Conflicting database TLS settings in DATABASE_URL and DB_SSL',
    );
  }
  const verify = rejectUnauthorized !== 'false';
  if (verify && (mode === 'no-verify' || rawSsl === 'no-verify')) {
    throw new Error(
      'DATABASE_URL disables certificate verification; configure a trusted CA instead',
    );
  }
  const enabled = requestedSsl === 'true' || urlEnables === true;
  if (url) {
    // Retain provider options, including sslrootcert/client certs and application_name.
    url.searchParams.delete('ssl');
    url.searchParams.delete('sslmode');
    url.searchParams.delete('uselibpqcompat');
    if (enabled)
      url.searchParams.set('sslmode', verify ? 'verify-full' : 'no-verify');
  }
  return {
    url: url?.toString(),
    ssl: enabled ? { rejectUnauthorized: verify } : false,
  };
}
