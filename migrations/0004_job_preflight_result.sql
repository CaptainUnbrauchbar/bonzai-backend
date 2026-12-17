-- The whole result of a job's last release pre-flight (AP-23 phase `release`) in JSON: `phase`, `status`,
-- `checked_at`, the blockers and warnings with their parameters (code, scope, expected, actual, filament id …) and
-- the `print_mapping`. The API serves it as `preflight_result`, with each text in the language of the request.
-- NULL for a job whose pre-flight has not run since this migration.

ALTER TABLE jobs ADD COLUMN preflight_result_json TEXT;
