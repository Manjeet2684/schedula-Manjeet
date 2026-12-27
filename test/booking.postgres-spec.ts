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
import { Doctor } from '../src/doctor/doctor.entity';
import { CustomAvailability } from '../src/availability/entities/custom-availability.entity';
import { User } from '../src/users/user.entity';
import { configureTestDatabase } from './test-database';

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

  async function waitForBlocked(
    table: string,
    blockerPid: number,
  ): Promise<number> {
    const until = Date.now() + 10000;
    while (Date.now() < until) {
      const rows: { pid: number }[] = await db.query(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND query LIKE $1 AND query LIKE '%FOR UPDATE%'
         AND $2::int = ANY(pg_blocking_pids(pid))`,
        ['%' + table + '%', blockerPid],
      );
      if (rows.length) return rows[0].pid;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(
      `No lock waiter found on ${table} blocked by ${blockerPid}`,
    );
  }

  async function slots(doctor: Session, date: string): Promise<Slot[]> {
    return (
      await api()
        .get('/patient/appointments/slots')
        .query({ doctorId: doctor.profileId, date })
        .expect(200)
    ).body as Slot[];
  }

  function bookSlot(
    patient: Session,
    doctor: Session,
    date: string,
    slot: Slot,
  ) {
    return api()
      .post('/appointment')
      .set('Authorization', bearer(patient))
      .send({
        doctorId: doctor.profileId,
        date,
        slotId: slot.id,
        startTime: slot.startTime,
        endTime: slot.endTime,
      });
  }

  function rescheduleSlot(
    patient: Session,
    id: string,
    date: string,
    slot: Slot,
  ) {
    return api()
      .patch('/appointment/' + id + '/reschedule')
      .set('Authorization', bearer(patient))
      .send({
        schedulingType: 'STREAM',
        date,
        slotId: slot.id,
        startTime: slot.startTime,
        endTime: slot.endTime,
      });
  }

  beforeAll(async () => {
    configureTestDatabase();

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
      const [{ pid }] = await runner.query(
        'SELECT pg_backend_pid()::int AS pid',
      );
      await waitForBlocked('doctor_schedule_configs', pid);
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

  it('rejects cached slot IDs after availability closes for booking and reschedule, preserving the original reservation', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(20),
      target = futureDate(21);
    await configure(doctor, SchedulingType.STREAM, [date, target]);
    const [original] = await slots(doctor, date);
    const [cached] = await slots(doctor, target);
    const existing = await bookSlot(patients[0], doctor, date, original).expect(
      201,
    );
    await api()
      .post('/doctor/availability/override')
      .set('Authorization', bearer(doctor))
      .send({
        date: target,
        startTime: '10:00',
        endTime: '11:00',
        isUnavailable: true,
      })
      .expect(201);
    expect(await slots(doctor, target)).toHaveLength(0);
    await bookSlot(patients[1], doctor, target, cached).expect(400);
    await rescheduleSlot(patients[0], existing.body.id, target, cached).expect(
      400,
    );
    expect(await active(doctor, target)).toHaveLength(0);
    expect((await active(doctor, date))[0].slotId).toBe(original.id);
    expect(
      (await db.getRepository(Slot).findOneByOrFail({ id: cached.id }))
        .isBooked,
    ).toBe(false);
  }, 30000);

  it('revalidates availability after waiting on the shared doctor lock', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(22);
    await configure(doctor, SchedulingType.STREAM, [date]);
    const [cached] = await slots(doctor, date);
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let pending: Promise<request.Response> | undefined;
    try {
      const [{ pid }] = await runner.query(
        'SELECT pg_backend_pid()::int AS pid',
      );
      await runner.manager.findOneOrFail(Doctor, {
        where: { id: doctor.profileId },
        lock: { mode: 'pessimistic_write' },
      });
      pending = bookSlot(patients[0], doctor, date, cached).then((r) => r);
      await waitForBlocked('doctors', pid);
      await runner.manager.update(
        CustomAvailability,
        { doctorId: doctor.profileId, date },
        { isUnavailable: true },
      );
      await runner.commitTransaction();
      expect((await pending).status).toBe(400);
      expect(await active(doctor, date)).toHaveLength(0);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
      if (pending) await pending;
    }
  }, 30000);

  it('preserves booked intervals when duration or scheduling mode changes and prevents overlaps on both APIs', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(23);
    await configure(doctor, SchedulingType.STREAM, [date]);
    const old = await slots(doctor, date);
    const booked = await bookSlot(patients[0], doctor, date, old[0]).expect(
      201,
    );
    await api()
      .post('/doctor/schedule-config')
      .set('Authorization', bearer(doctor))
      .send({ schedulingType: 'STREAM', slotDuration: 15, bufferTime: 0 })
      .expect(201);
    await bookSlot(patients[1], doctor, date, old[1]).expect(400);
    const changed = await slots(doctor, date);
    expect(changed.map((s) => s.isBooked)).toEqual([true, true, false, false]);
    await bookSlot(patients[1], doctor, date, changed[1]).expect(409);
    await api()
      .post('/patient/appointments/book')
      .set('Authorization', bearer(patients[1]))
      .send({
        doctorId: doctor.profileId,
        date,
        startTime: changed[1].startTime,
        endTime: changed[1].endTime,
      })
      .expect(409);
    await api()
      .post('/doctor/schedule-config')
      .set('Authorization', bearer(doctor))
      .send({ schedulingType: 'WAVE', maxCapacity: 3 })
      .expect(201);
    const wave = await api()
      .get('/patient/appointments/slots')
      .query({ doctorId: doctor.profileId, date })
      .expect(200);
    expect(wave.body.availableCapacity).toBe(0);
    expect((await bookWave(patients[1], doctor, date)).status).toBe(409);
    await bookSlot(patients[1], doctor, date, changed[2]).expect(409);
    expect((await active(doctor, date))[0].id).toBe(booked.body.id);
    await api()
      .patch('/appointment/' + booked.body.id + '/cancel')
      .set('Authorization', bearer(patients[0]))
      .expect(200);
    expect((await bookWave(patients[1], doctor, date)).status).toBe(201);
    await api()
      .post('/doctor/schedule-config')
      .set('Authorization', bearer(doctor))
      .send({ schedulingType: 'STREAM', slotDuration: 15, bufferTime: 0 })
      .expect(201);
    const afterWave = await slots(doctor, date);
    expect(afterWave.every((s) => s.isBooked)).toBe(true);
    await bookSlot(patients[2], doctor, date, afterWave[0]).expect(409);
    expect(await active(doctor, date)).toHaveLength(1);
  }, 30000);

  it('serializes the formerly deadlocking WAVE booking and reschedule interleaving', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(24),
      target = futureDate(25);
    await configure(doctor, SchedulingType.WAVE, [date, target], 4);
    const first = await bookWave(patients[0], doctor, date);
    const second = await bookWave(patients[1], doctor, date);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    let booking: Promise<request.Response> | undefined;
    let reschedule: Promise<request.Response> | undefined;
    try {
      const [{ pid }] = await runner.query(
        'SELECT pg_backend_pid()::int AS pid',
      );
      await runner.manager.findOneOrFail(Appointment, {
        where: { id: first.body.id },
        lock: { mode: 'pessimistic_write' },
      });
      booking = bookWave(patients[2], doctor, date);
      const bookingPid = await waitForBlocked('appointments', pid);
      reschedule = api()
        .patch('/appointment/' + second.body.id + '/reschedule')
        .set('Authorization', bearer(patients[1]))
        .send({ schedulingType: 'WAVE', date: target })
        .then((r) => r);
      await waitForBlocked('doctors', bookingPid);
      await runner.commitTransaction();
      const [b, r] = await Promise.all([booking, reschedule]);
      expect(b.status).toBe(201);
      expect(r.status).toBe(200);
      expect(
        (await active(doctor, date)).map((a) => a.tokenNumber).sort(),
      ).toEqual([1, 3]);
      expect((await active(doctor, target)).map((a) => a.tokenNumber)).toEqual([
        1,
      ]);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
      await Promise.all([booking, reschedule]);
    }
  }, 30000);

  it('rejects cached slot IDs after a recurring window is removed', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(26);
    const weekday = [
      'SUNDAY',
      'MONDAY',
      'TUESDAY',
      'WEDNESDAY',
      'THURSDAY',
      'FRIDAY',
      'SATURDAY',
    ][new Date(date + 'T12:00:00').getDay()];
    await configure(doctor, SchedulingType.STREAM, []);
    const recurring = await api()
      .post('/doctor/availability')
      .set('Authorization', bearer(doctor))
      .send({
        slots: [{ dayOfWeek: weekday, startTime: '10:00', endTime: '11:00' }],
      })
      .expect(201);
    const [cached] = await slots(doctor, date);
    await api()
      .delete('/doctor/availability/' + recurring.body[0].id)
      .set('Authorization', bearer(doctor))
      .expect(200);
    expect(await slots(doctor, date)).toHaveLength(0);
    await bookSlot(patients[0], doctor, date, cached).expect(400);
  }, 30000);

  it('rejects stale mode hints and cached legacy STREAM time ranges instead of silently booking WAVE', async () => {
    const doctor = await session('DOCTOR');
    const date = futureDate(27);
    await configure(doctor, SchedulingType.STREAM, [date]);
    const [cached] = await slots(doctor, date);
    await api()
      .post('/doctor/schedule-config')
      .set('Authorization', bearer(doctor))
      .send({ schedulingType: 'WAVE', maxCapacity: 2 })
      .expect(201);
    const path = '/patient/appointments/book';
    const body = {
      doctorId: doctor.profileId,
      date,
      startTime: cached.startTime,
      endTime: cached.endTime,
    };
    await api()
      .post(path)
      .set('Authorization', bearer(patients[0]))
      .send({ ...body, schedulingType: 'STREAM' })
      .expect(409);
    await api()
      .post(path)
      .set('Authorization', bearer(patients[0]))
      .send(body)
      .expect(409);
    expect(await active(doctor, date)).toHaveLength(0);
    await api()
      .post(path)
      .set('Authorization', bearer(patients[0]))
      .send({ doctorId: doctor.profileId, date, schedulingType: 'WAVE' })
      .expect(201);
  }, 30000);
});
