import {
  BadRequestException,
  ConflictException,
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
import { Slot } from '../slots/slot.entity';
import {
  BookAppointmentDto,
  UpsertScheduleConfigDto,
} from './dto/scheduling.dto';
import {
  DoctorScheduleConfig,
  SchedulingType,
} from './entities/doctor-schedule-config.entity';
import { SchedulingValidationService } from './scheduling-validation.service';
import {
  activeBookings,
  assertCurrentStreamSlot,
  loadWindows,
  lockConfig,
  lockDoctor,
  overlaps,
  resolveWaveWindow,
  streamGrid,
  TimeRange,
  Window,
} from './schedule-state';

export type StreamSlotView = {
  id: string;
  startTime: string;
  endTime: string;
  isBooked: boolean;
};
export type WaveSlotView = {
  startTime: string;
  endTime: string;
  maxCapacity: number;
  bookedCount: number;
  availableCapacity: number;
};

@Injectable()
export class SchedulingService {
  constructor(
    @InjectRepository(DoctorScheduleConfig)
    private readonly configRepo: Repository<DoctorScheduleConfig>,
    @InjectRepository(Doctor) private readonly doctorRepo: Repository<Doctor>,
    @InjectRepository(Patient)
    private readonly patientRepo: Repository<Patient>,
    private readonly availabilityService: AvailabilityService,
    private readonly validation: SchedulingValidationService,
    private readonly dataSource: DataSource,
  ) {}

  /** Persist the identity of a generated slot without overwriting its booking flag. */
  private async materializeStreamSlot(
    manager: EntityManager,
    doctorId: string,
    date: string,
    range: TimeRange,
  ): Promise<Slot> {
    const repo = manager.getRepository(Slot);
    const where = { doctorId, date, ...range };
    let slot = await repo.findOne({ where });
    if (!slot) {
      await repo
        .createQueryBuilder()
        .insert()
        .into(Slot)
        .values({ ...where, isBooked: false })
        .orIgnore()
        .execute();
      slot = await repo.findOneOrFail({ where });
    }
    return slot;
  }

  private async requireDoctorByUserId(userId: string): Promise<Doctor> {
    const doctor = await this.doctorRepo.findOne({ where: { userId } });
    if (!doctor)
      throw new NotFoundException(
        'Doctor profile not found. Create a doctor profile before managing schedule config.',
      );
    return doctor;
  }

  private async requirePatientByUserId(userId: string): Promise<Patient> {
    const patient = await this.patientRepo.findOne({ where: { userId } });
    if (!patient)
      throw new NotFoundException(
        'Patient profile not found. Create a patient profile before booking.',
      );
    return patient;
  }

  async upsertScheduleConfig(
    userId: string,
    dto: UpsertScheduleConfigDto,
  ): Promise<DoctorScheduleConfig> {
    this.validation.assertValidSchedulingType(dto.schedulingType);
    const doctor = await this.requireDoctorByUserId(userId);
    if (dto.schedulingType === SchedulingType.STREAM) {
      this.validation.assertStreamConfig(dto.slotDuration, dto.bufferTime);
    } else {
      this.validation.assertWaveConfig(dto.maxCapacity);
    }
    return this.dataSource.transaction(async (manager) => {
      await lockDoctor(manager, doctor.id);
      const repo = manager.getRepository(DoctorScheduleConfig);
      let config = await repo.findOne({
        where: { doctorId: doctor.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!config) config = repo.create({ doctorId: doctor.id });
      config.schedulingType = dto.schedulingType;
      if (dto.schedulingType === SchedulingType.STREAM) {
        config.slotDuration = dto.slotDuration!;
        config.bufferTime = dto.bufferTime ?? 0;
        config.maxCapacity = null;
      } else {
        config.maxCapacity = dto.maxCapacity!;
        config.slotDuration = null;
        config.bufferTime = null;
      }
      // Existing appointments are preserved; new bookings use this configuration.
      return repo.save(config);
    });
  }

  async getScheduleConfig(userId: string): Promise<DoctorScheduleConfig> {
    const doctor = await this.requireDoctorByUserId(userId);
    const config = await this.configRepo.findOne({
      where: { doctorId: doctor.id },
    });
    if (!config)
      throw new NotFoundException(
        'No schedule configuration found for this doctor. Set one via POST /doctor/schedule-config.',
      );
    return config;
  }

  async getSlots(
    doctorId: string,
    date: string,
  ): Promise<StreamSlotView[] | WaveSlotView | []> {
    this.validation.assertValidCalendarDate(date);
    // Slot listing also writes persisted STREAM identities, so use the same lock.
    return this.dataSource.transaction(async (manager) => {
      const doctor = await lockDoctor(manager, doctorId);
      const config = await lockConfig(manager, doctor.id);
      const windows = await loadWindows(
        this.availabilityService,
        manager,
        doctor,
        date,
      );
      if (!windows.length || windows.every((w) => w.isUnavailable)) return [];
      const booked = await activeBookings(manager, doctor.id, date);
      if (config.schedulingType === SchedulingType.STREAM) {
        const views: StreamSlotView[] = [];
        for (const range of streamGrid(windows, config)) {
          const slot = await this.materializeStreamSlot(
            manager,
            doctor.id,
            date,
            range,
          );
          views.push({
            id: slot.id,
            ...range,
            isBooked: slot.isBooked || booked.some((a) => overlaps(range, a)),
          });
        }
        return views;
      }
      const maxCapacity = config.maxCapacity ?? 0;
      this.validation.assertWaveConfig(maxCapacity);
      const wave = resolveWaveWindow(windows);
      if (!wave) return [];
      const bookedCount = booked.filter(
        (a) => a.appointmentType === SchedulingType.WAVE,
      ).length;
      return {
        ...wave,
        maxCapacity,
        bookedCount,
        availableCapacity: booked.some(
          (a) =>
            a.appointmentType === SchedulingType.STREAM && overlaps(wave, a),
        )
          ? 0
          : Math.max(0, maxCapacity - bookedCount),
      };
    });
  }

  async bookAppointment(
    userId: string,
    dto: BookAppointmentDto,
  ): Promise<Appointment> {
    const patient = await this.requirePatientByUserId(userId);
    this.validation.assertValidCalendarDate(dto.date);
    return this.dataSource.transaction(async (manager) => {
      const doctor = await lockDoctor(manager, dto.doctorId);
      const config = await lockConfig(manager, doctor.id);
      if (dto.schedulingType && dto.schedulingType !== config.schedulingType) {
        throw new ConflictException(
          'Schedule mode changed; refresh availability',
        );
      }
      const windows = await loadWindows(
        this.availabilityService,
        manager,
        doctor,
        dto.date,
      );
      if (config.schedulingType === SchedulingType.STREAM) {
        return this.bookStream(manager, patient, doctor, config, windows, dto);
      }
      return this.bookWave(manager, patient, doctor, config, windows, dto);
    });
  }

  private async bookStream(
    manager: EntityManager,
    patient: Patient,
    doctor: Doctor,
    config: DoctorScheduleConfig,
    windows: Window[],
    dto: BookAppointmentDto,
  ): Promise<Appointment> {
    if (!dto.startTime || !dto.endTime)
      throw new BadRequestException(
        'startTime and endTime are required when booking a STREAM slot',
      );
    const range = {
      startTime: this.validation.normalizeTime(dto.startTime),
      endTime: this.validation.normalizeTime(dto.endTime),
    };
    this.validation.assertValidTimeRange(range.startTime, range.endTime);
    this.validation.assertNotPastSlot(dto.date, range.startTime);
    assertCurrentStreamSlot(windows, config, range);
    if (
      (await activeBookings(manager, doctor.id, dto.date)).some((a) =>
        overlaps(range, a),
      )
    ) {
      throw new ConflictException('Slot overlaps an active appointment');
    }
    const persisted = await this.materializeStreamSlot(
      manager,
      doctor.id,
      dto.date,
      range,
    );
    const slot = await manager.findOne(Slot, {
      where: { id: persisted.id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!slot || slot.isBooked)
      throw new ConflictException('Slot is already booked');
    slot.isBooked = true;
    await manager.save(slot);
    return manager.save(
      manager.create(Appointment, {
        doctorId: doctor.id,
        patientId: patient.id,
        slotId: slot.id,
        appointmentType: SchedulingType.STREAM,
        date: dto.date,
        ...range,
        tokenNumber: null,
        status: AppointmentStatus.BOOKED,
      }),
    );
  }

  private async bookWave(
    manager: EntityManager,
    patient: Patient,
    doctor: Doctor,
    config: DoctorScheduleConfig,
    windows: Window[],
    dto: BookAppointmentDto,
  ): Promise<Appointment> {
    const capacity = config.maxCapacity ?? 0;
    this.validation.assertWaveConfig(capacity);
    const wave = resolveWaveWindow(windows);
    if (!wave)
      throw new BadRequestException(
        `No availability window for WAVE booking on ${dto.date}`,
      );
    // Older clients may send times without a mode. Do not silently turn a
    // cached STREAM interval into a different WAVE booking.
    if (
      (dto.startTime !== undefined || dto.endTime !== undefined) &&
      (dto.startTime !== wave.startTime || dto.endTime !== wave.endTime)
    ) {
      throw new ConflictException(
        'Wave time window changed; refresh availability',
      );
    }
    this.validation.assertNotPastSlot(dto.date, wave.startTime);
    if (
      (await activeBookings(manager, doctor.id, dto.date)).some(
        (a) => a.appointmentType === SchedulingType.STREAM && overlaps(wave, a),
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
      (a) => a.status === AppointmentStatus.BOOKED,
    );
    if (booked.length >= capacity)
      throw new ConflictException('Wave window is fully booked');
    if (booked.some((a) => a.patientId === patient.id))
      throw new ConflictException('Duplicate WAVE booking');
    const nextToken =
      dayAppointments.reduce((max, a) => Math.max(max, a.tokenNumber ?? 0), 0) +
      1;
    return manager.save(
      manager.create(Appointment, {
        doctorId: doctor.id,
        patientId: patient.id,
        appointmentType: SchedulingType.WAVE,
        date: dto.date,
        ...wave,
        tokenNumber: nextToken,
        status: AppointmentStatus.BOOKED,
      }),
    );
  }
}
