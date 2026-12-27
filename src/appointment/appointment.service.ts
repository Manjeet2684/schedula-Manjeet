import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import {
  Appointment,
  AppointmentStatus,
} from '../appointments/entities/appointment.entity';
import { AvailabilityService } from '../availability/availability.service';
import { Doctor } from '../doctor/doctor.entity';
import { Patient } from '../patient/patient.entity';
import {
  DoctorScheduleConfig,
  SchedulingType,
} from '../scheduling/entities/doctor-schedule-config.entity';
import { Slot } from '../slots/slot.entity';
import {
  activeBookings,
  assertCurrentStreamSlot,
  loadWindows,
  lockConfig,
  lockDoctor,
  overlaps,
  resolveWaveWindow,
  streamGrid,
} from '../scheduling/schedule-state';
import {
  CreateAppointmentDto,
  RescheduleAppointmentDto,
} from './dto/appointment.dto';
import {
  SlotUnavailableException,
  SuggestedSlotPayload,
} from './exceptions/slot-unavailable.exception';

const CUTOFF_MS = 30 * 60 * 1000;
const SUGGESTION_LOOKAHEAD_DAYS = 21;

@Injectable()
export class AppointmentService {
  constructor(
    @InjectRepository(Appointment)
    private readonly appointmentRepo: Repository<Appointment>,
    @InjectRepository(Doctor)
    private readonly doctorRepo: Repository<Doctor>,
    @InjectRepository(Patient)
    private readonly patientRepo: Repository<Patient>,
    private readonly availabilityService: AvailabilityService,
    private readonly dataSource: DataSource,
  ) {}

  private normalizeTime(time: string): string {
    const parts = time.split(':');
    return `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}`;
  }

  private fromDbTime(time: string): string {
    return this.normalizeTime(String(time).slice(0, 5));
  }

  private toCalendarDate(value: string | Date): string {
    if (typeof value === 'string') {
      return value.slice(0, 10);
    }
    return value.toISOString().slice(0, 10);
  }

  private toDateTime(date: string, startTime: string): Date {
    const [y, m, d] = date.split('-').map(Number);
    const start = this.normalizeTime(startTime);
    const [hh, mm] = start.split(':').map(Number);
    return new Date(y, m - 1, d, hh, mm);
  }

  private addDays(date: string, days: number): string {
    const [y, m, d] = date.split('-').map(Number);
    const next = new Date(y, m - 1, d + days);
    const yyyy = next.getFullYear();
    const mm = String(next.getMonth() + 1).padStart(2, '0');
    const dd = String(next.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  private assertNotPast(date: string, startTime: string): void {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new BadRequestException(
        `Invalid date "${date}": expected YYYY-MM-DD format`,
      );
    }
    const [y, m, d] = date.split('-').map(Number);
    const parsed = new Date(y, m - 1, d);
    if (
      parsed.getFullYear() !== y ||
      parsed.getMonth() !== m - 1 ||
      parsed.getDate() !== d
    ) {
      throw new BadRequestException(
        `Invalid date "${date}": not a real calendar date`,
      );
    }
    const start = this.normalizeTime(startTime);
    const [hh, mm] = start.split(':').map(Number);
    const slotStart = new Date(y, m - 1, d, hh, mm);
    if (slotStart.getTime() <= Date.now()) {
      throw new BadRequestException(
        `Cannot book a past slot: ${date} ${start} is in the past`,
      );
    }
  }

  /** Blocks cancel/reschedule when start is within 30 minutes (or already past). */
  private assertOutsideThirtyMinuteCutoff(
    date: string,
    startTime: string,
    action: 'cancel' | 'reschedule',
  ): void {
    const apptStart = this.toDateTime(
      this.toCalendarDate(date),
      this.fromDbTime(startTime),
    );
    const msUntil = apptStart.getTime() - Date.now();
    if (msUntil < CUTOFF_MS) {
      throw new BadRequestException(
        `Cannot ${action} within 30 minutes of the appointment start time`,
      );
    }
  }

  private toResponse(appointment: Appointment) {
    return {
      id: appointment.id,
      doctorId: appointment.doctorId,
      patientId: appointment.patientId,
      slotId: appointment.slotId ?? null,
      appointmentDate: appointment.date,
      startTime: this.fromDbTime(String(appointment.startTime)),
      endTime: this.fromDbTime(String(appointment.endTime)),
      status: appointment.status,
      appointmentType: appointment.appointmentType,
      tokenNumber: appointment.tokenNumber ?? null,
      createdAt: appointment.createdAt,
      updatedAt: appointment.updatedAt,
      doctor: appointment.doctor
        ? {
            id: appointment.doctor.id,
            fullName: appointment.doctor.fullName,
            specialization: appointment.doctor.specialization,
            consultationFee: appointment.doctor.consultationFee,
          }
        : undefined,
      patient: appointment.patient
        ? {
            id: appointment.patient.id,
            fullName: appointment.patient.fullName,
            age: appointment.patient.age,
            gender: appointment.patient.gender,
            contactDetails: appointment.patient.contactDetails,
          }
        : undefined,
      slot: appointment.slot
        ? {
            id: appointment.slot.id,
            date: appointment.slot.date,
            startTime: this.fromDbTime(String(appointment.slot.startTime)),
            endTime: this.fromDbTime(String(appointment.slot.endTime)),
            isBooked: appointment.slot.isBooked,
          }
        : null,
    };
  }

  private async requirePatient(userId: string): Promise<Patient> {
    const patient = await this.patientRepo.findOne({ where: { userId } });
    if (!patient) {
      throw new NotFoundException(
        'Patient profile not found. Create a patient profile before managing appointments.',
      );
    }
    return patient;
  }

  private async requireDoctorByUser(userId: string): Promise<Doctor> {
    const doctor = await this.doctorRepo.findOne({ where: { userId } });
    if (!doctor) {
      throw new NotFoundException(
        'Doctor profile not found. Create a doctor profile before viewing appointments.',
      );
    }
    return doctor;
  }

  private async releaseStreamSlot(
    manager: EntityManager,
    slotId: string | null | undefined,
    doctorId: string,
  ): Promise<void> {
    if (!slotId) {
      return;
    }
    const slot = await manager
      .createQueryBuilder(Slot, 's')
      .setLock('pessimistic_write')
      .where('s.id = :id AND s.doctorId = :doctorId', { id: slotId, doctorId })
      .getOne();
    if (slot) {
      slot.isBooked = false;
      await manager.save(slot);
    }
  }

  private async findNextStreamSuggestion(
    manager: EntityManager,
    doctor: Doctor,
    config: DoctorScheduleConfig,
    afterDate: string,
    afterStart: string,
    excludeId: string,
  ): Promise<SuggestedSlotPayload | null> {
    const now = Date.now();
    for (let offset = 0; offset <= SUGGESTION_LOOKAHEAD_DAYS; offset++) {
      const date = this.addDays(afterDate, offset);
      const windows = await loadWindows(
        this.availabilityService,
        manager,
        doctor,
        date,
      );
      const grid = streamGrid(windows, config);
      const active = (await activeBookings(manager, doctor.id, date)).filter(
        (a) => a.id !== excludeId,
      );
      // Only suggest persisted identities that are still on the current grid.
      const slots = await manager.find(Slot, {
        where: { doctorId: doctor.id, date, isBooked: false },
        order: { startTime: 'ASC' },
      });
      for (const slot of slots) {
        const startTime = this.fromDbTime(String(slot.startTime));
        const endTime = this.fromDbTime(String(slot.endTime));
        if (offset === 0 && startTime <= afterStart) continue;
        if (this.toDateTime(date, startTime).getTime() <= now) continue;
        if (
          !grid.some((g) => g.startTime === startTime && g.endTime === endTime)
        )
          continue;
        if (active.some((a) => overlaps({ startTime, endTime }, a))) continue;
        return {
          slotId: slot.id,
          date,
          startTime,
          endTime,
          schedulingType: SchedulingType.STREAM,
        };
      }
    }
    return null;
  }

  private async findNextWaveSuggestion(
    manager: EntityManager,
    doctor: Doctor,
    maxCapacity: number,
    fromDateExclusive: string,
    patientId: string,
  ): Promise<SuggestedSlotPayload | null> {
    const now = Date.now();
    for (let offset = 1; offset <= SUGGESTION_LOOKAHEAD_DAYS; offset++) {
      const date = this.addDays(fromDateExclusive, offset);
      const wave = resolveWaveWindow(
        await loadWindows(this.availabilityService, manager, doctor, date),
      );
      if (!wave || this.toDateTime(date, wave.startTime).getTime() <= now)
        continue;
      const active = await activeBookings(manager, doctor.id, date);
      if (
        active.some(
          (a) =>
            a.appointmentType === SchedulingType.STREAM && overlaps(wave, a),
        )
      )
        continue;
      const booked = active.filter(
        (a) => a.appointmentType === SchedulingType.WAVE,
      );
      if (
        booked.length < maxCapacity &&
        !booked.some((a) => a.patientId === patientId)
      ) {
        return {
          slotId: null,
          date,
          ...wave,
          schedulingType: SchedulingType.WAVE,
        };
      }
    }
    return null;
  }

  /** The appointment's doctor never changes. Read the id without taking a
   * row lock, then lock the doctor before acquiring any appointment/slot locks.
   */
  private async appointmentDoctor(
    manager: EntityManager,
    appointmentId: string,
    patientId: string,
  ): Promise<Doctor> {
    const snapshot = await manager.findOne(Appointment, {
      where: { id: appointmentId },
    });
    if (!snapshot) throw new NotFoundException('Appointment not found');
    if (snapshot.patientId !== patientId)
      throw new ForbiddenException('You can only manage your own appointments');
    return lockDoctor(manager, snapshot.doctorId);
  }

  /**
   * Atomic STREAM booking: doctor -> config -> slot; revalidate live grid and overlaps.
   * Unique partial index on appointments.slot_id (BOOKED) is the hard DB guard.
   */
  async book(userId: string, dto: CreateAppointmentDto) {
    const patient = await this.requirePatient(userId);

    const startTime = this.normalizeTime(dto.startTime);
    const endTime = this.normalizeTime(dto.endTime);
    this.assertNotPast(dto.date, startTime);

    return this.dataSource.transaction(async (manager) => {
      const doctor = await lockDoctor(manager, dto.doctorId);
      const config = await lockConfig(manager, doctor.id);
      // Recheck the time after potentially waiting for a doctor lock.
      this.assertNotPast(dto.date, startTime);
      assertCurrentStreamSlot(
        await loadWindows(this.availabilityService, manager, doctor, dto.date),
        config,
        { startTime, endTime },
      );

      const slot = await manager
        .createQueryBuilder(Slot, 's')
        .setLock('pessimistic_write')
        .where('s.id = :id AND s.doctorId = :doctorId', {
          id: dto.slotId,
          doctorId: doctor.id,
        })
        .getOne();

      if (!slot) {
        throw new NotFoundException('Slot not found');
      }

      const slotStart = this.fromDbTime(String(slot.startTime));
      const slotEnd = this.fromDbTime(String(slot.endTime));
      const slotDate = this.toCalendarDate(slot.date as string);

      if (
        slot.doctorId !== dto.doctorId ||
        slotDate !== dto.date ||
        slotStart !== startTime ||
        slotEnd !== endTime
      ) {
        throw new BadRequestException(
          'slotId does not match the provided doctorId/date/startTime/endTime',
        );
      }

      if (slot.isBooked) {
        throw new BadRequestException('Slot already booked');
      }

      if (
        (await activeBookings(manager, doctor.id, dto.date)).some((a) =>
          overlaps({ startTime, endTime }, a),
        )
      ) {
        throw new ConflictException('Slot overlaps an active appointment');
      }

      slot.isBooked = true;
      await manager.save(slot);

      const appointment = manager.create(Appointment, {
        doctorId: doctor.id,
        patientId: patient.id,
        slotId: slot.id,
        appointmentType: SchedulingType.STREAM,
        date: dto.date,
        startTime,
        endTime,
        tokenNumber: null,
        status: AppointmentStatus.BOOKED,
      });

      const saved = await manager.save(appointment);
      return this.toResponse(
        await manager.findOneOrFail(Appointment, {
          where: { id: saved.id },
          relations: ['doctor', 'patient', 'slot'],
        }),
      );
    });
  }

  async listMine(userId: string) {
    const patient = await this.requirePatient(userId);
    const rows = await this.appointmentRepo.find({
      where: { patientId: patient.id },
      relations: ['doctor', 'slot'],
      order: { date: 'ASC', startTime: 'ASC' },
    });
    return rows.map((row) => this.toResponse(row));
  }

  async listForDoctor(userId: string) {
    const doctor = await this.requireDoctorByUser(userId);
    const rows = await this.appointmentRepo.find({
      where: { doctorId: doctor.id },
      relations: ['patient', 'slot'],
      order: { date: 'ASC', startTime: 'ASC' },
    });
    return rows.map((row) => this.toResponse(row));
  }

  async cancel(userId: string, appointmentId: string) {
    const patient = await this.requirePatient(userId);

    return this.dataSource.transaction(async (manager) => {
      await this.appointmentDoctor(manager, appointmentId, patient.id);

      // After the doctor lock, lock the appointment without nullable outer joins.
      const appointment = await manager
        .createQueryBuilder(Appointment, 'a')
        .setLock('pessimistic_write')
        .where('a.id = :id', { id: appointmentId })
        .getOne();

      if (!appointment) {
        throw new NotFoundException('Appointment not found');
      }

      if (appointment.patientId !== patient.id) {
        throw new ForbiddenException(
          'You can only cancel your own appointments',
        );
      }

      if (appointment.status === AppointmentStatus.CANCELLED) {
        throw new BadRequestException('Appointment is already cancelled');
      }

      const apptDate = this.toCalendarDate(appointment.date as string);
      const apptStart = this.fromDbTime(String(appointment.startTime));

      this.assertOutsideThirtyMinuteCutoff(apptDate, apptStart, 'cancel');

      appointment.status = AppointmentStatus.CANCELLED;
      await manager.save(appointment);

      if (appointment.slotId) {
        await this.releaseStreamSlot(
          manager,
          appointment.slotId,
          appointment.doctorId,
        );
      }

      return this.toResponse(
        await manager.findOneOrFail(Appointment, {
          where: { id: appointment.id },
          relations: ['doctor', 'patient', 'slot'],
        }),
      );
    });
  }

  async reschedule(
    userId: string,
    appointmentId: string,
    dto: RescheduleAppointmentDto,
  ) {
    if (
      dto.schedulingType !== SchedulingType.STREAM &&
      dto.schedulingType !== SchedulingType.WAVE
    ) {
      throw new BadRequestException(
        `Invalid scheduling type "${String(dto.schedulingType)}": must be STREAM or WAVE`,
      );
    }

    const patient = await this.requirePatient(userId);

    return this.dataSource.transaction(async (manager) => {
      const doctor = await this.appointmentDoctor(
        manager,
        appointmentId,
        patient.id,
      );
      const config = await lockConfig(manager, doctor.id);

      const appointment = await manager
        .createQueryBuilder(Appointment, 'a')
        .setLock('pessimistic_write')
        .where('a.id = :id', { id: appointmentId })
        .getOne();

      if (!appointment) {
        throw new NotFoundException('Appointment not found');
      }

      if (appointment.patientId !== patient.id) {
        throw new ForbiddenException(
          'You can only reschedule your own appointments',
        );
      }

      if (appointment.status === AppointmentStatus.CANCELLED) {
        throw new BadRequestException(
          'Cannot reschedule a cancelled appointment',
        );
      }

      const currentDate = this.toCalendarDate(appointment.date as string);
      const currentStart = this.fromDbTime(String(appointment.startTime));
      this.assertOutsideThirtyMinuteCutoff(
        currentDate,
        currentStart,
        'reschedule',
      );

      if (dto.schedulingType === SchedulingType.STREAM) {
        return this.rescheduleToStream(
          manager,
          appointment,
          doctor,
          config,
          dto,
          currentDate,
          currentStart,
        );
      }

      return this.rescheduleToWave(
        manager,
        appointment,
        doctor,
        config,
        dto,
        currentDate,
      );
    });
  }

  private async rescheduleToStream(
    manager: EntityManager,
    appointment: Appointment,
    doctor: Doctor,
    config: DoctorScheduleConfig,
    dto: RescheduleAppointmentDto,
    currentDate: string,
    currentStart: string,
  ) {
    if (!dto.slotId || !dto.startTime || !dto.endTime) {
      throw new BadRequestException(
        'slotId, startTime, and endTime are required for STREAM reschedule',
      );
    }

    const startTime = this.normalizeTime(dto.startTime);
    const endTime = this.normalizeTime(dto.endTime);
    this.assertNotPast(dto.date, startTime);

    const sameSlot =
      (appointment.slotId && appointment.slotId === dto.slotId) ||
      (appointment.appointmentType === SchedulingType.STREAM &&
        currentDate === dto.date &&
        currentStart === startTime &&
        this.fromDbTime(String(appointment.endTime)) === endTime);

    if (sameSlot) {
      throw new BadRequestException(
        'Cannot reschedule to the same slot/time already booked',
      );
    }

    assertCurrentStreamSlot(
      await loadWindows(this.availabilityService, manager, doctor, dto.date),
      config,
      { startTime, endTime },
    );

    const target = await manager
      .createQueryBuilder(Slot, 's')
      .setLock('pessimistic_write')
      .where('s.id = :id AND s.doctorId = :doctorId', {
        id: dto.slotId,
        doctorId: doctor.id,
      })
      .getOne();

    if (!target) {
      throw new NotFoundException('Slot not found');
    }

    const slotDate = this.toCalendarDate(target.date as string);
    const slotStart = this.fromDbTime(String(target.startTime));
    const slotEnd = this.fromDbTime(String(target.endTime));

    if (target.doctorId !== doctor.id) {
      throw new BadRequestException(
        'Target slot must belong to the same doctor',
      );
    }

    if (
      slotDate !== dto.date ||
      slotStart !== startTime ||
      slotEnd !== endTime
    ) {
      throw new BadRequestException(
        'slotId does not match the provided date/startTime/endTime',
      );
    }

    const occupied = (await activeBookings(manager, doctor.id, dto.date)).some(
      (a) => a.id !== appointment.id && overlaps({ startTime, endTime }, a),
    );
    if (target.isBooked || occupied) {
      const suggested = await this.findNextStreamSuggestion(
        manager,
        doctor,
        config,
        dto.date,
        startTime,
        appointment.id,
      );
      throw new SlotUnavailableException(suggested);
    }

    const oldSlotId = appointment.slotId;
    // Avoid unique conflicts if DB has a partial unique index: release then reserve.
    if (oldSlotId && oldSlotId !== target.id) {
      await this.releaseStreamSlot(manager, oldSlotId, doctor.id);
    }

    target.isBooked = true;
    await manager.save(target);

    appointment.slotId = target.id;
    appointment.appointmentType = SchedulingType.STREAM;
    appointment.date = dto.date;
    appointment.startTime = startTime;
    appointment.endTime = endTime;
    appointment.tokenNumber = null;
    await manager.save(appointment);

    return this.toResponse(
      await manager.findOneOrFail(Appointment, {
        where: { id: appointment.id },
        relations: ['doctor', 'patient', 'slot'],
      }),
    );
  }

  private async rescheduleToWave(
    manager: EntityManager,
    appointment: Appointment,
    doctor: Doctor,
    config: DoctorScheduleConfig,
    dto: RescheduleAppointmentDto,
    currentDate: string,
  ) {
    if (
      appointment.appointmentType === SchedulingType.WAVE &&
      currentDate === dto.date
    ) {
      throw new BadRequestException(
        'Cannot reschedule to the same slot/time already booked',
      );
    }

    if (config.schedulingType !== SchedulingType.WAVE) {
      throw new ConflictException(
        'Schedule mode changed; refresh availability',
      );
    }
    const maxCapacity = config.maxCapacity ?? 0;
    if (maxCapacity <= 0) {
      throw new BadRequestException(
        'Invalid maxCapacity: must be greater than 0 for WAVE scheduling',
      );
    }

    const wave = resolveWaveWindow(
      await loadWindows(this.availabilityService, manager, doctor, dto.date),
    );
    if (!wave) {
      throw new NotFoundException(
        `Wave window not found for doctor on ${dto.date}`,
      );
    }

    this.assertNotPast(dto.date, wave.startTime);

    if (
      (await activeBookings(manager, doctor.id, dto.date)).some(
        (a) =>
          a.id !== appointment.id &&
          a.appointmentType === SchedulingType.STREAM &&
          overlaps(wave, a),
      )
    ) {
      throw new ConflictException('Wave overlaps an active STREAM appointment');
    }

    const dayAppointments = await manager
      .createQueryBuilder(Appointment, 'a')
      .setLock('pessimistic_write')
      .where('a.doctorId = :doctorId', { doctorId: doctor.id })
      .andWhere('a.date = :date', { date: dto.date })
      .andWhere('a.appointmentType = :type', { type: SchedulingType.WAVE })
      .orderBy('a.tokenNumber', 'ASC')
      .getMany();

    const booked = dayAppointments.filter(
      (a) => a.status === AppointmentStatus.BOOKED && a.id !== appointment.id,
    );

    if (booked.length >= maxCapacity) {
      const suggested = await this.findNextWaveSuggestion(
        manager,
        doctor,
        maxCapacity,
        dto.date,
        appointment.patientId,
      );
      throw new SlotUnavailableException(suggested);
    }

    if (booked.some((a) => a.patientId === appointment.patientId)) {
      throw new ConflictException(
        'You already have a BOOKED WAVE appointment with this doctor on the target date',
      );
    }

    const oldSlotId = appointment.slotId;
    await this.releaseStreamSlot(manager, oldSlotId, doctor.id);

    const maxToken = dayAppointments.reduce(
      (max, a) => Math.max(max, a.tokenNumber ?? 0),
      0,
    );
    const nextToken = maxToken + 1;

    appointment.slotId = null;
    appointment.appointmentType = SchedulingType.WAVE;
    appointment.date = dto.date;
    appointment.startTime = wave.startTime;
    appointment.endTime = wave.endTime;
    appointment.tokenNumber = nextToken;
    await manager.save(appointment);

    return this.toResponse(
      await manager.findOneOrFail(Appointment, {
        where: { id: appointment.id },
        relations: ['doctor', 'patient', 'slot'],
      }),
    );
  }
}
