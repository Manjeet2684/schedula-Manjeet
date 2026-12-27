// Only run against a disposable, explicitly designated local instance.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:18080');
if (
  !['127.0.0.1', 'localhost'].includes(base.hostname) ||
  base.protocol !== 'http:' ||
  process.env.SCHEDULA_SMOKE_CONFIRM !== 'disposable'
) {
  throw new Error('Use a disposable local instance and set SCHEDULA_SMOKE_CONFIRM=disposable');
}

async function call(method, path, body, token, origin) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(origin ? { Origin: origin } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const raw = await res.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = raw; }
  return { status: res.status, data, headers: res.headers };
}
async function expect(method, path, status, body, token, origin) {
  const r = await call(method, path, body, token, origin);
  assert.equal(r.status, status, method + ' ' + path);
  return r;
}
const deadline = Date.now() + 90000;
while (true) {
  try { if ((await call('GET', '/')).status === 200) break; } catch { /* wait */ }
  if (Date.now() > deadline) throw new Error('API did not become ready');
  await new Promise(r => setTimeout(r, 1000));
}

const password = 'smoke-' + randomUUID();
async function create(role) {
  const email = 'smoke-' + randomUUID() + '@example.invalid';
  const fullName = 'Synthetic ' + role;
  await expect('POST', '/auth/signup', 201, { email, password, role, fullName });
  const login = await expect('POST', '/auth/login', 201, { email, password });
  const token = login.data.access_token;
  assert.ok(token);
  const profile = await expect('POST', role === 'DOCTOR' ? '/doctor/profile' : '/patient/profile', 201,
    role === 'DOCTOR'
      ? { fullName, specialization: 'General practice', experience: 5, qualification: 'MBBS', consultationFee: 500, availability: 'Test window', profileDetails: 'Synthetic fixture' }
      : { fullName, age: 25, gender: 'Other', contactDetails: 'Synthetic fixture' },
    token);
  return { token, id: profile.data.id };
}
const doctor = await create('DOCTOR');
const patient = await create('PATIENT');
const date = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
const range = { date, startTime: '10:00', endTime: '11:00' };
await expect('POST', '/doctor/schedule-config', 201, { schedulingType:'STREAM', slotDuration:30, bufferTime:0 }, doctor.token);
await expect('POST', '/doctor/availability/override', 201, range, doctor.token);
const path = '/patient/appointments/slots?doctorId=' + doctor.id + '&date=' + date;
const list = await expect('GET', path, 200);
assert.equal(list.data.length, 2);
const body = { doctorId:doctor.id, date, slotId:list.data[0].id, startTime:list.data[0].startTime, endTime:list.data[0].endTime };
await expect('POST', '/appointment', 401, body);
const booked = await expect('POST', '/appointment', 201, body, patient.token);
await expect('PATCH', '/appointment/' + booked.data.id + '/cancel', 200, undefined, patient.token);
await expect('POST', '/doctor/availability/override', 201, { ...range, isUnavailable:true }, doctor.token);
assert.deepEqual((await expect('GET', path, 200)).data, []);
await expect('POST', '/appointment', 400, body, patient.token);

const trusted = await expect('GET', '/', 200, undefined, undefined, 'http://localhost:3001');
assert.equal(trusted.headers.get('access-control-allow-origin'), 'http://localhost:3001');
const other = await expect('GET', '/', 200, undefined, undefined, 'https://untrusted.example.invalid');
assert.equal(other.headers.get('access-control-allow-origin'), null);
console.log('HTTP smoke passed: real auth, booking, cancellation, stale-slot rejection and production CORS.');
