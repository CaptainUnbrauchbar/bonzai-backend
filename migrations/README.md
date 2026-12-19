# Migrations

The schema of the bridge's SQLite database, as numbered SQL files: `0001_short_name.sql`, `0002_…`. The bridge
applies the ones a database has not seen yet at every start, in order, each in one transaction
(`src/db/migrate.ts`).

- A schema change is always a **new** file with the next number. The numbers count up from 0001 without gaps.
- A migration that has been released is **never changed**. The runner keeps a checksum of every applied file and
  refuses to start when one differs.
- Tables are `STRICT`. Timestamps are ISO 8601 in UTC as text (`2026-12-14T19:03:00Z`), columns in snake_case.
- A rule that must hold whatever the code does is also a constraint in the schema.
- A migration that deletes data is cleared with the maintainer before it is released.

| File | Content |
| --- | --- |
| `0001_queue.sql` | The machine queue: `jobs` and `plate` (rules in `docs/QUEUE.md`) |
| `0002_queue_metadata.sql` | Build plate type on the bed (`plate.plate_type`, B16) and parsed `.gcode.3mf` metadata on `jobs` |
| `0003_job_print_mapping.sql` | The filament mapping of a job's release pre-flight (`jobs.print_mapping_json`), compared at the start (AP-24) |
| `0004_job_preflight_result.sql` | The whole result of a job's last release pre-flight (`jobs.preflight_result_json`), served as `preflight_result` |
| `0005_job_start.sql` | What the queue runner keeps of a start: why a job went back on hold (`jobs.hold_reason`) and its file name on the USB stick (`jobs.remote_name`) |
| `0006_spool_copy.sql` | The bridge's read-only copy of the app's filament spools (`spool_copy`, unique by tag UID and AMS spool ID) and the state of its refreshes (`spool_sync`) |
| `0007_slot_assignment.sql` | The spools in the slots (`slot_assignment`, AP-33): one row per slot, a spool in one slot at most, how it came about and the K profile selected last |
| `0008_print_records.sql` | The print records (`print_records`, AP-27): one row per print, of a queue job or from the printer's screen – times, result, when the queue gave up on a start that may still have begun, outcome, progress, the file's grams per filament with the slot and spool at the start, room for the energy (AP-44); at most one open |
| `0009_outbox.sql` | The outbox to the app (`outbox`, AP-27): entries with a UUID as idempotency key, target, payload, state (`pending`, `delivered`, `parked`, `expired`), attempts, next try, time to live, last error |
| `0010_outbox_app_error.sql` | The app's own error code and message of an outbox entry's last failed try (`outbox.app_error_code`, `app_error_message`), shown before a parked entry is sent again |
| `0011_spool_copy_slicer_preset.sql` | The OrcaSlicer filament preset name of each spool in the copy (`spool_copy.slicer_preset`, from the app's item), passed on per AMS slot in the snapshot |
| `0012_notice_memory.sql` | What the notice detectors remember across a restart (`notice_memory`, AP-40): the print last seen and how far it was reported, the HMS errors reported |
| `0013_print_record_usage.sql` | What a print took per filament and spool (`print_records.usage_json`, AP-34): the bookings with the share they were scaled with, whether they were sent, the app's answers |
| `0014_job_edit.sql` | What a person sets on a job before its release: the slots chosen by hand (`jobs.filament_overrides_json`) and the print options of `project_file` (`bed_leveling`, `flow_cali`, `timelapse`) |
| `0015_print_record_energy.sql` | The energy of a print from the smart plug (AP-44): how it was taken (`print_records.energy_method`, `counter` or `power`) and the summed power as a cross-check (`energy_power_wh`); what is measured while a print runs (`print_energy`), so that a restart loses nothing |
| `0017_job_print_error.sql` | The printer's own reason a print failed: the last non-zero `print_error` of the job's print (`jobs.print_error`) and the HMS codes active then (`jobs.print_error_hms_json`), served on a `FAILED` job |
| `0018_slot_cali_nozzle.sql` | The nozzle diameter a slot's K profile was chosen for (`slot_assignment.cali_nozzle`, NULL unknown), so that a nozzle change is noticed at the start |
| `0019_job_queue_indexes.sql` | Two partial indexes on `jobs`: `jobs_open` (the jobs that have not ended, by queue position) and `jobs_ended_latest` (the ended ones, the latest first), so that the queue's decision and the lists do not scan or sort the ended rows |
