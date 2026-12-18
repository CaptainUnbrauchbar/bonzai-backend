-- The energy of a print from the smart plug (AP-44, `src/services/plug/energy.ts`), on its print record (migration
-- 0008, which made room for `energy_wh` and `price_per_kwh`): written when the record ends, in the same savepoint.
-- `energy_method`: how `energy_wh` was taken – `counter` from the plug's energy counter of today (a midnight reset
-- handled), `power` from its power reports summed over time when the counter could not be used. `energy_power_wh`:
-- the sum of the power reports, kept beside the counter's value as a cross-check; `NULL` when it could not be summed.
--
-- `print_energy`: what is measured while a print runs, so that a restart of the bridge loses nothing of the counter.
-- One row per open record; removed when the record ends. `day_start_kwh`: the counter at the start of the print, or
-- 0 after a midnight reset; `last_kwh`: the counter last taken and `last_at` when the plug reported it (its local day
-- tells a midnight from a dip); `carried_wh`: the energy of the days before the last reset; `power_wh` and `power_s`:
-- the power reports summed so far and the seconds they cover.

ALTER TABLE print_records ADD COLUMN energy_method TEXT CHECK (
  energy_method IS NULL OR energy_method IN ('counter', 'power')
);
ALTER TABLE print_records ADD COLUMN energy_power_wh REAL CHECK (energy_power_wh IS NULL OR energy_power_wh >= 0);

CREATE TABLE print_energy (
  record_id INTEGER PRIMARY KEY,
  day_start_kwh REAL CHECK (day_start_kwh IS NULL OR day_start_kwh >= 0),
  last_kwh REAL CHECK (last_kwh IS NULL OR last_kwh >= 0),
  last_at TEXT,
  carried_wh REAL NOT NULL DEFAULT 0 CHECK (carried_wh >= 0),
  power_wh REAL NOT NULL DEFAULT 0 CHECK (power_wh >= 0),
  power_s REAL NOT NULL DEFAULT 0 CHECK (power_s >= 0),
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((day_start_kwh IS NULL) = (last_kwh IS NULL)),
  CHECK ((last_kwh IS NULL) = (last_at IS NULL))
) STRICT;
