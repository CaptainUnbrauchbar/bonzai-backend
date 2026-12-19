-- The nozzle a slot's K profile was chosen for (AP-33, `src/services/printer/kprofile.ts`), kept beside `cali_idx` of
-- migration 0007. The printer's profiles are per filament ID and nozzle diameter, but the printer keeps a slot's
-- `cali_idx` through a nozzle change: without the diameter the start sees the same `cali_idx` and sends nothing,
-- though the profile was chosen for the other nozzle. `cali_nozzle`: the nozzle diameter in mm the choice was made
-- for; NULL when unknown (every row from before this migration, a slot without a choice, an original Bambu spool).

ALTER TABLE slot_assignment ADD COLUMN cali_nozzle REAL CHECK (cali_nozzle IS NULL OR cali_nozzle > 0);
