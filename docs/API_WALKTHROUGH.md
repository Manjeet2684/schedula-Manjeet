# API walkthrough

Use a disposable local database, not a real clinic or patient environment. The examples use a Node.js 24 script, no additional packages. It creates synthetic accounts, configures a future STREAM window, books a slot and cancels it. The two synthetic users remain in the demo database.

Save as `demo.mjs` locally and run `node demo.mjs` after starting the API. The sample talks only to the local API.

```js
import { randomUUID } from 'node:crypto';

const base = 'http://localhost:3000';
const password = randomUUID();
const date = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);

async function call(path, method = 'GET', body, token) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${raw}`);
  return raw ? JSON.parse(raw) : null;
}

async function register(role) {
  const email = `demo-${randomUUID()}@example.invalid`;
  await call('/auth/signup', 'POST', { email, password, role, fullName: 'Demo ' + role });
  const login = await call('/auth/login', 'POST', { email, password });
  return login.access_token;
}

const doctorToken = await register('DOCTOR');
const patientToken = await register('PATIENT');
const doctor = await call('/doctor/profile', 'POST', {
  fullName: 'Demo Doctor',
  specialization: 'General practice',
  experience: 5,
  qualification: 'MBBS',
  consultationFee: 500,
  availability: 'Demo',
  profileDetails: 'Synthetic profile',
}, doctorToken);
await call('/patient/profile', 'POST', {
  fullName: 'Demo Patient',
  age: 25,
  gender: 'Other',
  contactDetails: 'Demo only',
}, patientToken);

await call('/doctor/availability/override', 'POST', {
  date, startTime: '10:00', endTime: '11:00',
}, doctorToken);
await call('/doctor/schedule-config', 'POST', {
  schedulingType: 'STREAM', slotDuration: 30, bufferTime: 0,
}, doctorToken);

const slots = await call(`/patient/appointments/slots?doctorId=${doctor.id}&date=${date}`);
const slot = slots.find((item) => !item.isBooked);
if (!slot) throw new Error('No available slot');
const booking = await call('/appointment', 'POST', {
  doctorId: doctor.id,
  slotId: slot.id,
  date,
  startTime: slot.startTime,
  endTime: slot.endTime,
}, patientToken);

console.log('Booked', booking.id, booking.appointmentDate, booking.startTime);
const cancelled = await call(`/appointment/${booking.id}/cancel`, 'PATCH', undefined, patientToken);
console.log('Status after cancellation:', cancelled.status);
```

For WAVE scheduling, configure the doctor with `{ "schedulingType": "WAVE", "maxCapacity": 3 }` and create a date override. Discover the window using the same public slots endpoint, then use `POST /patient/appointments/book` with `{ "doctorId": "...", "date": "YYYY-MM-DD" }`. A successful booking returns a token number.

For rescheduling, use `PATCH /appointment/:id/reschedule`:

- STREAM: provide `schedulingType`, target `slotId`, `date`, `startTime`, `endTime`.
- WAVE: provide `schedulingType: "WAVE"` and target `date`.
- A target conflict can return a suggested alternative, if available. The caller must explicitly request the new target; the service does not automatically rebook on a suggestion.

Further examples: [appointment Postman collection](appointment-apis.postman_collection.json), [rescheduling collection](../Rescheduling.postman_collection.json).
