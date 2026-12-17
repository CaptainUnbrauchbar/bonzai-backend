-- The filament mapping of a job's release pre-flight (AP-23 phase `release`), as the ready-to-send `print_mapping`
-- (`use_ams`, `ams_mapping`, `ams_mapping2`) in JSON. The start (AP-24) sends only when the pre-flight of phase
-- `start` maps the filaments the same way: a spool changed after the release blocks the start. NULL until a
-- pre-flight has produced a mapping.

ALTER TABLE jobs ADD COLUMN print_mapping_json TEXT;
