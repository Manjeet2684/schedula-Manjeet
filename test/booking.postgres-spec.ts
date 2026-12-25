import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource, In } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  Appointment,
  AppointmentStatus,
} from '../src/appointments/entities/appointment.entity';
import {
  DoctorScheduleConfig,
  SchedulingType,
} from '../src/scheduling/entities/doctor-schedule-config.entity';
import { Slot } from '../src/slots/slot.entity';
import { User } from '../src/users/user.entity';

type Session = { token: string; profileId: string };

function futureDate(offset: number): string {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

describe('Booking invariants (real PostgreSQL + HTTP)', () => {
  let app: INestApplication;
  let db: DataSource;
  const userIds: string[] = [];
  let patients: Session[];
  const password = 'local-test-password';

  const api = () => request(app.getHttpServer());
  const bearer = (session: Session) => `Bearer ${session.token}`;

  async function session(role: 'DOCTOR' | 'PATIENT'): Promise<Session> {
    const email = `fixture-${randomUUID()}@example.invalid`;
    const fullName = `Test ${role}`;
    const signup = await api()
      .post('/auth/signup')
      .send({ email, password, role, fullName })
      .expect(201);
    userIds.push(signup.body.id as string);
    expect(signup.body.password).toBeUndefined();

    const login = await api()
      .post('/auth/login')
      .send({ email, password })
      .expect(201);
    const token = login.body.access_token as string;
    expect(token).toBeTruthy();
    const profile = await api()
      .post(role === 'DOCTOR' ? '/doctor/profile' : '/patient/profile')
      .set('Authorization', `Bearer ${token}`)
      .send(
        role === 'DOCTOR'
          ? {
              fullName,
              specialization: 'General practice',
              experience: 5,
              qualification: 'MBBS',
              consultationFee: 500,
              availability: 'Test window',
              profileDetails: 'Synthetic fixture',
            }
          : {
              fullName,
              age: 25,
              gender: 'Other',
              contactDetails: 'Synthetic fixture',
            },
      )
      .expect(201);
    return { token, profileId: profile.body.id as string };
  }

  async function configure(
    doctor: Session,
    schedulingType: SchedulingType,
    dates: string[],
    maxCapacity = 2,
  ) {
    await api()
      .post('/doctor/schedule-config')
      .set('Authorization', bearer(doctor))
      .send(
        schedulingType === SchedulingType.STREAM
          ? { schedulingType, slotDuration: 30, bufferTime: 0 }
          : { schedulingType, maxCapacity },
      )
      .expect(201);
    for (const date of dates) {
      await api()
        .post('/doctor/availability/override')
        .set('Authorization', bearer(doctor))
        .send({ date, startTime: '10:00', endTime: '11:00' })
        .expect(201);
    }
  }

  async function bookWave(patient: Session, doctor: Session, date: string) {
    return api()
      .post('/patient/appointments/book')
      .set('Authorization', bearer(patient))
      .send({ doctorId: doctor.profileId, date });
  }

  async function active(doctor: Session, date: string) {
    return db.getRepository(Appointment).findBy({
      doctorId: doctor.profileId,
      date,
      status: AppointmentStatus.BOOKED,
    });
  }

  beforeAll(async () => {
    // Never fall back to app credentials or a production database.
    const rawUrl = process.env.SCHEDULA_TEST_DATABASE_URL;
    if (!rawUrl) {
      throw new Error(
        'Set SCHEDULA_TEST_DATABASE_URL to a dedicated local *_test database',
      );
    }
    const url = new URL(rawUrl);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      !url.pathname.endsWith('_test')
    ) {
      throw new Error(
        'PostgreSQL integration tests require a local *_test database',
      );
    }
    process.env.DATABASE_URL = rawUrl;
    process.env.DB_SSL = 'false';
    process.env.JWT_SECRET = randomUUID() + randomUUID();

    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    db = app.get(DataSource);
    patients = await Promise.all(
      Array.from({ length: 4 }, () => session('PATIENT')),
    );
  }, 60000);

  afterAll(async () => {
    try {
      // Clean up only entities owned by these uniquely identified fixture users.
      if (db?.isInitialized && userIds.length > 0) {
        await db.getRepository(User).delete({ id: In(userIds) });
      }
    } finally {
      await app?.close();
    }
  }, 15000);

  it('materializes one row per STREAM window under parallel first-time requests', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(10);
    await configure(doctor, SchedulingType.STREAM, [date]);

    const replies = await Promise.all(
      Array.from({ length: 8 }, () =>
        api().get('/patient/appointments/slots').query({
          doctorId: doctor.profileId,
          date,
        }),
      ),
    );
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(reply.body).toHaveLength(2);
      expect(reply.body.map((slot: Slot) => slot.id)).toEqual(
        replies[0].body.map((slot: Slot) => slot.id),
      );
    }
    expect(
      await db
        .getRepository(Slot)
        .countBy({ doctorId: doctor.profileId, date }),
    ).toBe(2);
  }, 30000);

  it('permits only one active STREAM booking across both API paths and releases it on cancellation', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(11);
    await configure(doctor, SchedulingType.STREAM, [date]);

    const slots = await api()
      .get('/patient/appointments/slots')
      .query({ doctorId: doctor.profileId, date })
      .expect(200);
    const slot = slots.body[0] as Slot;
    const body = {
      doctorId: doctor.profileId,
      date,
      startTime: slot.startTime,
      endTime: slot.endTime,
    };
    await api()
      .post('/appointment')
      .send({ ...body, slotId: slot.id })
      .expect(401);
    await api()
      .post('/appointment')
      .set('Authorization', bearer(doctor))
      .send({ ...body, slotId: slot.id })
      .expect(403);

    const replies = await Promise.all([
      api()
        .post('/appointment')
        .set('Authorization', bearer(patients[0]))
        .send({ ...body, slotId: slot.id }),
      api()
        .post('/patient/appointments/book')
        .set('Authorization', bearer(patients[1]))
        .send(body),
    ]);
    const winner = replies.findIndex((r) => r.status === 201);
    expect(winner).toBeGreaterThanOrEqual(0);
    expect([400, 409]).toContain(replies[1 - winner].status);

    const initiallyBooked = await active(doctor, date);
    expect(initiallyBooked).toHaveLength(1);
    expect(initiallyBooked[0].slotId).toBe(slot.id);
    expect(
      (await db.getRepository(Slot).findOneByOrFail({ id: slot.id })).isBooked,
    ).toBe(true);

    const cancelPath = `/appointment/${initiallyBooked[0].id}/cancel`;
    await api()
      .patch(cancelPath)
      .set('Authorization', bearer(patients[1 - winner]))
      .expect(403);
    await api()
      .patch(cancelPath)
      .set('Authorization', bearer(patients[winner]))
      .expect(200);
    expect(await active(doctor, date)).toHaveLength(0);
    expect(
      (await db.getRepository(Slot).findOneByOrFail({ id: slot.id })).isBooked,
    ).toBe(false);

    await api()
      .post('/appointment')
      .set('Authorization', bearer(patients[1 - winner]))
      .send({ ...body, slotId: slot.id })
      .expect(201);
    expect(await active(doctor, date)).toHaveLength(1);
  }, 30000);

  it('allocates distinct WAVE tokens and enforces capacity under contention', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(12);
    await configure(doctor, SchedulingType.WAVE, [date], 2);

    const replies = await Promise.all(
      patients.map((p) => bookWave(p, doctor, date)),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([201, 201, 409, 409]);
    const booked = await active(doctor, date);
    expect(booked).toHaveLength(2);
    expect(booked.map((a) => a.tokenNumber).sort()).toEqual([1, 2]);
    expect(booked.every((a) => a.slotId == null)).toBe(true);
  }, 30000);

  it('uses the current locked WAVE capacity after a concurrent configuration update', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(13);
    await configure(doctor, SchedulingType.WAVE, [date], 2);
    expect((await bookWave(patients[0], doctor, date)).status).toBe(201);

    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let pending: Promise<request.Response> | undefined;
    try {
      await runner.manager
        .createQueryBuilder(DoctorScheduleConfig, 'c')
        .setLock('pessimistic_write')
        .where('c.doctorId = :doctorId', { doctorId: doctor.profileId })
        .getOneOrFail();

      pending = bookWave(patients[1], doctor, date);
      // Do not rely on arbitrary sleeps to arrange the race: observe the
      // second transaction waiting on the configuration row in PostgreSQL.
      const deadline = Date.now() + 10000;
      let waiting = false;
      while (Date.now() < deadline) {
        const rows: { waiting: boolean }[] = await db.query(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database()
               AND wait_event_type = 'Lock'
               AND query LIKE '%doctor_schedule_configs%'
               AND query LIKE '%FOR UPDATE%'
           ) AS waiting`,
        );
        if (rows[0].waiting) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);
      await runner.manager.update(
        DoctorScheduleConfig,
        { doctorId: doctor.profileId },
        { maxCapacity: 1 },
      );
      await runner.commitTransaction();
      expect((await pending).status).toBe(409);
      expect(await active(doctor, date)).toHaveLength(1);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
      if (pending) await pending;
    }
  }, 30000);

  it('rejects a WAVE reschedule that would create a second active booking for the same patient', async () => {
    const doctor = await session('DOCTOR');
    const firstDate = futureDate(14);
    const targetDate = futureDate(15);
    await configure(doctor, SchedulingType.WAVE, [firstDate, targetDate], 3);

    const first = await bookWave(patients[0], doctor, firstDate);
    expect(first.status).toBe(201);
    expect((await bookWave(patients[0], doctor, targetDate)).status).toBe(201);

    await api()
      .patch(`/appointment/${first.body.id}/reschedule`)
      .set('Authorization', bearer(patients[0]))
      .send({ schedulingType: 'WAVE', date: targetDate })
      .expect(409);
    expect(await active(doctor, firstDate)).toHaveLength(1);
    expect(await active(doctor, targetDate)).toHaveLength(1);
  }, 30000);
});
