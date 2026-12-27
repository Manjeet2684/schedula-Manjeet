# Implemented entity relationship diagram

This is the **current PostgreSQL schema** based on the TypeORM entities and committed migrations. It supersedes neither the historical Day 1 design notes nor the application code.

[![Eight implemented tables, selected key columns and foreign-key relationships.](assets/implemented-erd.png)](assets/implemented-erd.png)

The diagram focuses on the eight domain tables; internal migration tracking and non-key audit/profile fields are omitted for readability.

## Relationships

| Parent | Child | Cardinality | Foreign key |
| --- | --- | --- | --- |
| users | doctors | 1 to 0..1 | doctors.user_id (unique) |
| users | patients | 1 to 0..1 | patients.user_id (unique) |
| doctors | doctor_schedule_configs | 1 to 0..1 | doctor_schedule_configs.doctor_id (unique) |
| doctors | recurring_availability | 1 to 0..many | recurring_availability.doctor_id |
| doctors | custom_availability | 1 to 0..many | custom_availability.doctor_id |
| doctors | slots | 1 to 0..many | slots.doctor_id |
| doctors | appointments | 1 to 0..many | appointments.doctor_id |
| patients | appointments | 1 to 0..many | appointments.patient_id |
| slots | appointments | 0..1 slot per appointment; 0..many appointments per slot across history | appointments.slot_id (nullable) |

The profile role restriction is enforced by the API. The database foreign keys themselves do not enforce mutually exclusive roles. Slots are derived from availability by application logic; there is no availability foreign-key column in the slots table.

## Constraint details

| Database constraint | Purpose |
| --- | --- |
| Unique `users.email` | One account per exact email value |
| Unique `doctors.user_id`, `patients.user_id` | One profile of each type per user |
| Unique `doctor_schedule_configs.doctor_id` | At most one configuration per doctor |
| `UQ_slots_doctor_date_start_end` | A single slot identity for a doctor, date and exact interval |
| `UQ_appointments_active_slot` | Partial unique index for non-null slot IDs with status BOOKED; cancelled history may retain the reference |
| `UQ_appointments_wave_token` | Unique doctor/date/token for WAVE records with a non-null token, including cancelled history |

`appointments.status` is BOOKED or CANCELLED. `appointmentType` and `schedulingType` are STREAM or WAVE. A WAVE appointment has a nullable slot ID and a token number; a normal STREAM appointment has a slot ID and a null token. The slot foreign key uses ON DELETE SET NULL; the other illustrated foreign keys use ON DELETE CASCADE.

Capacity, overlap, current effective availability and cross-mode compatibility are checked by services in transactions; the database indexes alone do not enforce all scheduling rules.

## Source of truth

- [Users](../src/users/user.entity.ts), [doctors](../src/doctor/doctor.entity.ts) and [patients](../src/patient/patient.entity.ts)
- [Recurring availability](../src/availability/entities/recurring-availability.entity.ts) and [custom availability](../src/availability/entities/custom-availability.entity.ts)
- [Schedule configuration](../src/scheduling/entities/doctor-schedule-config.entity.ts), [slots](../src/slots/slot.entity.ts) and [appointments](../src/appointments/entities/appointment.entity.ts)
- [Committed migrations](../src/migrations)

Initial concepts such as notifications and separate specialty assignment tables are intentionally excluded because they do not exist in the implemented schema. See the [historical Day 1 design](ER_DIAGRAM.md) for the original planning diagram.
