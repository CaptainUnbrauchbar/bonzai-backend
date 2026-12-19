-- The printer's own reason a print failed (to-do job-print-error-code): the last non-zero `print_error` the printer
-- reported while the job's print ran, paused or failed, and the active HMS codes of that look. The printer clears
-- both a few seconds after a failure, so the job keeps them for the card and the details long after.
-- `print_error`: the numeric code (e.g. 50348044 = 0x0300400C), NULL while none was seen. Only a FAILED job serves it:
-- the queue clears it when the job ends COMPLETED or CANCELLED, and when a paused print resumes without a code.
-- `print_error_hms_json`: a JSON array of the HMS codes as `XXXX-XXXX-XXXX-XXXX`, NULL when none were active.
-- Both are NULL for every job before this migration.

ALTER TABLE jobs ADD COLUMN print_error INTEGER CHECK (print_error IS NULL OR print_error BETWEEN 1 AND 4294967295);
ALTER TABLE jobs ADD COLUMN print_error_hms_json TEXT;
