import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { EntityManager } from 'typeorm';
import {
  Appointment,
  AppointmentStatus,
} from '../appointments/entities/appointment.entity';
import type { AvailabilityService } from '../availability/availability.service';
import { Doctor } from '../doctor/doctor.entity';
import {
  DoctorScheduleConfig,
  SchedulingType,
} from './entities/doctor-schedule-config.entity';
import { SchedulingValidationService } from './scheduling-validation.service';

export type Window = {
  startTime: string;
  endTime: string;
  isUnavailable?: boolean;
};
export type TimeRange = { startTime: string; endTime: string };

// Every scheduling writer must acquire this stable row first. Unlike a config
// row it already exists before a doctor creates their first schedule.
export async function lockDoctor(
  manager: EntityManager,
  doctorId: string,
): Promise<Doctor> {
  const doctor = await manager.findOne(Doctor, {
    where: { id: doctorId },
    lock: { mode: 'pessimistic_write' },
  });
  if (!doctor) throw new NotFoundException('Doctor not found');
  return doctor;
}

export async function lockConfig(
  manager: EntityManager,
  doctorId: string,
): Promise<DoctorScheduleConfig> {
  const config = await manager.findOne(DoctorScheduleConfig, {
    where: { doctorId },
    lock: { mode: 'pessimistic_write' },
  });
  if (!config)
    throw new NotFoundException(
      `Doctor ${doctorId} has no schedule configuration`,
    );
  return config;
}

export async function loadWindows(
  availability: AvailabilityService,
  manager: EntityManager,
  doctor: Doctor,
  date: string,
): Promise<Window[]> {
  const validation = new SchedulingValidationService();
  validation.assertValidCalendarDate(date);
  const rows = await availability.getEffectiveForDate(
    doctor.userId,
    date,
    manager,
  );
  return rows.map((row) => ({
    startTime: validation.fromDbTime(String(row.startTime)),
    endTime: validation.fromDbTime(String(row.endTime)),
    isUnavailable: 'isUnavailable' in row && row.isUnavailable,
  }));
}

const validation = new SchedulingValidationService();

export function streamGrid(
  windows: Window[],
  config: DoctorScheduleConfig,
): TimeRange[] {
  if (config.schedulingType !== SchedulingType.STREAM) {
    throw new ConflictException('Schedule mode changed; refresh availability');
  }
  const duration = config.slotDuration ?? 0;
  const buffer = config.bufferTime ?? 0;
  validation.assertStreamConfig(duration, buffer);
  const slots: TimeRange[] = [];
  for (const window of windows) {
    if (window.isUnavailable) continue;
    validation.assertValidTimeRange(window.startTime, window.endTime);
    const end = validation.toMinutes(window.endTime);
    for (
      let start = validation.toMinutes(window.startTime);
      start + duration <= end;
      start += duration + buffer
    ) {
      slots.push({
        startTime: validation.minutesToTime(start),
        endTime: validation.minutesToTime(start + duration),
      });
    }
  }
  return slots;
}

export function assertCurrentStreamSlot(
  windows: Window[],
  config: DoctorScheduleConfig,
  range: TimeRange,
): void {
  if (
    !streamGrid(windows, config).some(
      (slot) =>
        slot.startTime === range.startTime && slot.endTime === range.endTime,
    )
  ) {
    throw new BadRequestException(
      'Slot no longer matches current availability; refresh available slots',
    );
  }
}

export function resolveWaveWindow(windows: Window[]): TimeRange | null {
  const usable = windows.filter((w) => !w.isUnavailable);
  if (!usable.length) return null;
  return {
    startTime: validation.minutesToTime(
      Math.min(...usable.map((w) => validation.toMinutes(w.startTime))),
    ),
    endTime: validation.minutesToTime(
      Math.max(...usable.map((w) => validation.toMinutes(w.endTime))),
    ),
  };
}

export function overlaps(range: TimeRange, booking: TimeRange): boolean {
  return validation.timesOverlap(
    range.startTime,
    range.endTime,
    validation.fromDbTime(String(booking.startTime)),
    validation.fromDbTime(String(booking.endTime)),
  );
}

export async function activeBookings(
  manager: EntityManager,
  doctorId: string,
  date: string,
): Promise<Appointment[]> {
  return manager.find(Appointment, {
    where: { doctorId, date, status: AppointmentStatus.BOOKED },
  });
}
