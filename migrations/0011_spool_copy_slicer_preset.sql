-- The name of the OrcaSlicer filament preset of each spool in the copy (to-do `bridge-orca-preset-per-slot`, AP-37):
-- the app's derived, read-only `slicer_preset` of the item, a property of the spool's category there (so the
-- item's `updated_at` does not change with it; every full refresh replaces it). `NULL`: the category names none, or
-- the app does not send the field (bruno-workshop v1.9.0 and older). The snapshot passes it on per AMS slot for the
-- spool assigned there, for the OrcaSlicer plug-in.
--
-- Number 0011 was free on `main` when this was written; another open branch may take 0011 as well, and the one
-- merged second is renumbered at its merge (a migration not yet released may be renamed, never a released one).

ALTER TABLE spool_copy ADD COLUMN slicer_preset TEXT;
