# Printer recordings

MQTT recordings of the owner's P2S with an AMS 2 Pro, made with `spikes/printer/record.ts` and `send.ts` during spike
B (2026-12-16/17, firmware: printer 01.03.00.00, AMS 2 Pro 05.00.22.22, filament buffer 01.01.16.19). They are the
test data of the state model (step 1.7) and of the mock printer that replays them (step 1.9).

## Format

One JSON object per line, gzipped: `t` (the time the message arrived, ISO 8601), `topic`, `payload` (the message as
the printer sent it, or as we sent it on the request topic). Read them with `node:zlib` (`gunzipSync`) and split on
new lines.

## Cleaned

Every file went through `spikes/printer/scrub.ts`, and `scrub.ts --check` passed on all of them. The serial number is
`PRINTER-SERIAL`, module serials are `SN-<n>`, the RFID identifiers of Bambu spools are `TAG-<n>`, IP addresses are
`IP-<n>` (as integers in `net.info`: small numbers), job and file names are `FILE-<n>`. All files of a
run share one mapping, so the same value has the same placeholder in every file. In addition the files were searched
for the host name and the Wi-Fi name of the home network: neither occurs. `printer-fixtures.test.ts` keeps them that
way.

## The recordings

`send-*` files hold one command and the answers that came within a few seconds; the others were recorded over a
whole topic. Details of what happened, with times: the findings of spike B in `spikes/README.md`.

| File (label) | What happened |
| --- | --- |
| `…-session` | Run 1 from the first connect: idle printer after a finished print, `pushall`, `get_version`, the chamber light off and on, FTPS uploads, `extrusion_cali_get`; a third-party spool pushed into slot 1 near the end |
| `…-print-ams` | A whole print from AMS slot 1 (`project_file` with `ams_mapping` `[0]`), about 15 min, to `FINISH` |
| `…-filament-setting` | `ams_filament_setting` on slot 3 (a third-party TPU spool) to PLA orange and back |
| `…-pause-resume-stop` | Run 2: a print started, paused, resumed and stopped (state `FAILED`, `print_error` 50348044) |
| `…-filament-change` | Unloading slot 1 and loading slot 4 from the printer's screen, with the `ams_status` sequence |
| `…-slot-insert` | Spools pulled and pushed in: a third-party spool with and without a loaded slot, one with our NFC tag on its flange (both orientations), a Bambu spool (RFID read, fill estimation) |
| `…-plate-check` | A start with a `bed_type` that does not match the plate (no warning), stopped; the detected plate in `device.plate` |
| `…-print-external` | Loading the external spool from the screen, a refused start during the load purge (`ERROR STATE`), a whole print from the external spool with the air purification at the end; a spool pushed into slot 2 during the print |
| `…-send-<command>` | The answers to `get_version`, `pushall`, `ledctrl`, `extrusion_cali_get`, `project_file`, `ams_filament_setting`, `pause`, `resume`, `stop` |
