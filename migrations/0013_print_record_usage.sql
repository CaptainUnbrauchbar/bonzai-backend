-- What a print took per filament and spool (AP-34, `src/services/channel/bookings.ts`), on its print record
-- (migration 0008): written once, when the record ends, in the same transaction as the record's end and the
-- bookings' outbox entries. `usage_json`: the cause and the printed share the file's grams were scaled with, whether
-- the bookings went to the app, and one entry per filament used – the booking's id when sent, the filament, the slot
-- and the spool at the start, the grams, and the app's answer once it came. `NULL`: nothing computed (the print runs,
-- never printed, or came from the printer's screen without the file's data).

ALTER TABLE print_records ADD COLUMN usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json));
