# Phase 0 spikes

Throw-away scripts that check the protocol assumptions of the
[scope, section 4](https://github.com/CaptainUnbrauchbar/bruno/blob/main/docs/PROJECT_SCOPE.md) on the
real hardware ([development plan](../docs/DEVELOPMENT_PLAN.md), phase 0, steps 0.2–0.4), OrcaSlicer's command
line for phase 5 (step 0.7), an OrcaSlicer plug-in that lets the filament list follow the AMS (step 0.8), and the
first step of the smart plug (AP-44, spike F).
They are never imported by `src/`, are not part of the build and have their own `package.json`, so the bridge's
dependencies stay clean.

Rules for the session at the machine:

- Anything that starts a print, moves, heats or writes filament settings only prints the exact JSON unless
  `--yes` is given. Reading is always allowed.
- A print start also needs `--plate-clear`. Look at the plate first, every time: the rule that nothing starts a
  print on a plate nobody has confirmed as empty holds for the spikes too.
- Raw data stays out of git: `printer/raw/`, `orca-upload/received/` and `.env` are ignored. Recordings enter the
  repository only after `printer/scrub.ts` and a look by a person.
- Never paste values from `.env`, the serial number or IP addresses into an issue. The scripts do not print the
  serial number; `get-version` hides module serials.

## Setup

Node.js 24 or newer (runs the TypeScript directly). From the repository root:

```
cd spikes
npm install
cp .env.example .env        # then fill in PRINTER_HOST (the IP), PRINTER_SERIAL, PRINTER_ACCESS_CODE
npm test                    # optional: unit and smoke tests, no hardware needed
```

All commands below are run from `spikes/`. Every script prints one line starting with `error:` when something
is wrong (`SPIKE_DEBUG=1` shows the stack trace).

| Path | What |
| --- | --- |
| `orca-upload/server.ts` | OctoPrint look-alike for OrcaSlicer (spike A) |
| `orca-upload/make-test-3mf.ts` | writes a fake `.gcode.3mf` for a test without a slicer |
| `printer/record.ts` | records every MQTT message to `printer/raw/*.ndjson` (spike B) |
| `printer/send.ts` | publishes one command, shows the answer |
| `printer/upload.ts` | FTPS to the USB stick: `list`, `info`, `put`, `rm` |
| `printer/scrub.ts` | turns raw recordings into fixtures, `--check` checks them |
| `camera/go2rtc.yaml.example` | go2rtc configuration for the camera |
| `nfc/py/openspool.py` | NFC with `pyscard` (spike C) |
| `nfc/node/openspool.ts` | NFC with `nfc-pcsc`, own package (spike C) |
| `slicer/setup.sh` | OrcaSlicer's command line on Debian 13: packages, OrcaSlicer, data folder (spike D) |
| `slicer/slice.sh` | slices one model as the bridge would: no display, no network; prints time and result |
| `slicer/set-bed-type.sh` | sets the plate type in a 3MF; not needed for the plate type, which `--curr-bed-type` sets (corrected 2026-12-18) |
| `slicer/make-test-models.ts` | writes three STL test models with overhangs |
| `slicer/profiles/` | presets in the form OrcaSlicer saves the user's own: `inherits` and the differences |
| `orca-plugin/slots-server.ts` | serves the printer's AMS as `GET /api/printer` like the bridge, or a fixture (spike E) |
| `orca-plugin/bonzai_filament_sync.py` | the OrcaSlicer plug-in: the filament list follows the AMS |
| `orca-plugin/fixtures/` | the AMS of 2026-12-16 as a report and as the snapshot made from it |
| `plug/sem6000.ts` | the smart plug: scan, sign in, read once, switch only when asked (spike F) |

---

## Spike A – OrcaSlicer upload (AP-03)

Runs on the development machine, no printer needed.

**Goal:** a copy of the P2S profile in OrcaSlicer uploads a `.gcode.3mf` to an OctoPrint-style endpoint, and we
know what the slicer loses that way.

### Steps

1. Optional dry check without a slicer:
   ```
   node orca-upload/make-test-3mf.ts test.gcode.3mf --plates 2
   node orca-upload/server.ts --port 5000 --api-key test123
   curl -H "X-Api-Key: test123" -F "file=@test.gcode.3mf" -F "print=false" http://127.0.0.1:5000/api/files/local
   ```
   (`curl.exe` in PowerShell.) Delete `test.gcode.3mf` afterwards.
2. Start the endpoint (with a key of your choice, to see how the slicer sends it):
   ```
   node orca-upload/server.ts --port 5000 --api-key <any test key>
   ```
   It prints the addresses to type into OrcaSlicer. Windows Defender Firewall may ask to allow Node.js on
   private networks; allow it only if the slicer runs on another machine.
3. In OrcaSlicer (UI paths from the OrcaSlicer 2.4.0 release notes and the SimplyPrint guide; marked where not
   confirmed):
   1. Select the P2S printer preset and open it for editing (the edit icon next to the printer selector).
   2. Switch on **Advanced** in the settings view.
   3. *Printer settings → Basic information → Advanced*: tick **Use 3rd-party print host**. (Location confirmed
      by the SimplyPrint guide for Bambu printers; the config key `bbl_use_printhost` is from the scope, not
      confirmed by documentation.)
   4. Same section: tick **Use 3MF instead of G-code** (exists since OrcaSlicer 2.4.0, per its release notes;
      config key `use_3mf` not confirmed by documentation).
   5. Save as a **new** preset (e.g. "P2S – bridge test") so the original stays untouched. Exact dialog
      wording: not confirmed.
   6. Click the connection (Wi-Fi) icon next to the printer selector – it appears for Bambu presets only after
      step 3. Set **Host Type** to Octo/Klipper (label: not confirmed; the config default is "OctoPrint"),
      **Hostname, IP or URL** to an address printed by the server, **API Key / Password** to your test key.
      Press **Test** if the dialog has it (not confirmed) – the server log should show `GET /api/version`.
   7. Slice a small model with two plates and use the upload button next to "Slice" (labels such as
      "Upload"/"Print" not confirmed). Try once "upload only" and once "upload and print".
4. Stop the server with Ctrl+C. Files are in `orca-upload/received/` (git-ignored). Profile names inside the
   file may be personal: do not commit received files.

### What to look at

The server log shows per request the method, path, `X-Api-Key`, `Content-Type`, `Content-Length`,
`User-Agent`, every form field (`print`, `select`, `path`, ...), file name and size, and then the ZIP entries,
whether `Metadata/slice_info.config` and `Metadata/plate_N.gcode` exist, and the plate numbers. A request that
answers 404 is one the slicer needs and we do not imitate yet.

### Findings to note

Run on 2026-12-16: the endpoint on the server (Debian 13, Node 24), OrcaSlicer on the Windows development machine.

- [x] OrcaSlicer version: **2.5.4**
- [x] Options found where described (yes/no, actual place): yes – **Use 3rd-party print host** and **Use 3MF
      instead of G-code** exist and work
- [x] `GET /api/version` answered and accepted by the slicer's test (yes/no, message): yes, the test passed
- [x] How the key arrives (`X-Api-Key` or other header): `X-Api-Key`
- [x] `POST /api/files/local` received; form fields and values for "upload" and for "print": `print` = `false`
      (upload) or `true` (upload and print), `path` = `""`, and **`plateindex`** (e.g. `2`) – a field not
      listed above, sent with both
- [x] Received file ends in `.gcode.3mf`: yes; contains `Metadata/slice_info.config`: yes; plates listed:
      **only the plate that was sent.** One upload carries the G-code of one plate: from a project with two
      plates, sending plate 2 gave the thumbnails of both plates but only `Metadata/plate_2.gcode`, and
      `slice_info.config` with `plate=2`, `printer_model_id=N7`, the time prediction and the weight. So a job is
      one plate, and the bridge takes the plate from `plateindex` and the file – never assumes plate 1
- [x] Other requests the slicer made (404s in the log): none
- [x] Lost in the slicer with the print host on: AMS sync (filament list from the printer): none – the slicer
      shows no AMS or device information; device tab (what it shows now): no printer information; anything
      else: nothing noticed. The owner had never installed the Bambu network plugin in OrcaSlicer (until now they
      worked in Bambu Studio), so OrcaSlicer had shown no printer data before either. The app and the bridge take
      that role
- [x] Verdict: acceptable – the owner moves from Bambu Studio to OrcaSlicer (Bambu Studio offers no third-party
      print host for Bambu printers, as the owner understands it; not checked further). The "virtual printer"
      alternative is not needed for this
- [ ] yauzl on a real file (how it felt, anything surprising; it is a candidate for the bridge's ZIP reader).
      Desk impression: the 3.x promise API (`openPromise`, `eachEntry()`, `openReadStreamPromise`) reads
      entries without loading the whole file; `autoClose: false` is needed to read an entry and keep
      iterating. ______

---

## Spike B – printer (AP-01)

Runs on the development machine or the server, in the printer's network. Uses the libraries planned for the
bridge (`mqtt`, `basic-ftp`), so it also answers whether they cope with the printer.

### At the printer first

- LAN Only **on**, developer mode **on**, LAN Only Liveview **on**; a USB stick inserted (FAT32/exFAT – note
  which): all three on; the stick is **FAT32**, about 115 GiB, formatted by the printer itself.
- Firmware installed on 2026-12-14 – **installed, not yet tested with the bridge**. Confirm with `get-version`:

  | Module | Expected | Seen |
  | --- | --- | --- |
  | P2S (`ota`) | 01.03.00.00 | 01.03.00.00 |
  | AMS 2 Pro (own power supply) | 05.00.22.22 | 05.00.22.22 (module `n3f/0`) |
  | Filament buffer (`ahb`) | 01.01.16.19 | 01.01.16.19 |

- Note IP (only in `.env`), serial (only in `.env`), access code (only in `.env`). Has the access code changed
  after switching LAN Only on? No, it did not change.

### Order of commands

Keep a recorder running in a second terminal for the whole session (one file per topic via `--label`):

```
node printer/record.ts --label session            # Ctrl+C to stop; survives dropped connections
```

1. **Read.**
   ```
   node printer/send.ts get-version                  # firmware of printer, AMS, buffer
   node printer/send.ts pushall                      # full state; --full prints it all
   ```
   Look at: the status line (`state=… % layer … nozzle … bed …`) and how often reports come.
2. **Developer mode works** (a harmless write):
   ```
   node printer/send.ts light off                    # dry run: prints the JSON
   node printer/send.ts light off --yes
   node printer/send.ts light on --yes
   ```
3. **FTPS to the stick.**
   ```
   node printer/upload.ts info                       # FEAT, SYST, PWD, AVBL (free space?)
   node printer/upload.ts list
   node printer/upload.ts put <your sliced file>.gcode.3mf
   node printer/upload.ts list
   node printer/upload.ts put <file> --as cache/x.gcode.3mf     # expected to fail: note the FTP code
   ```
   Look at: TLS version, "data channel: … TLS session reused: true", the size check, errors verbatim. Add
   `--verbose` to see the FTP dialogue.
4. **K profiles and filament settings** on one AMS slot with a third-party spool (never on a Bambu spool):
   ```
   node printer/send.ts cali-get                     # lists cali_idx, filament_id, name, k_value
   node printer/send.ts ams-filament-setting --ams-id 0 --tray-id 1 --tray-info-idx GFL99 --tray-color FFAA00 \
     --nozzle-temp-min 190 --nozzle-temp-max 220 --tray-type PLA          # dry run first, then add --yes
   node printer/send.ts cali-sel --ams-id 0 --slot-id 1 --cali-idx <from cali-get> --filament-id GFL99   # then --yes
   node printer/send.ts pushall                      # read back: tray_info_idx, tray_color, temps, cali_idx
   ```
   If `ams-filament-setting` shows no effect, try again with `--with-slot-id` (see "to verify").
5. **Print start, external spool** (plate clear, small test model on plate 1, file uploaded in step 3).
   Restart the recorder with `--label print-external`.
   ```
   node printer/send.ts project-file <name>.gcode.3mf --plate 1 --external --from-3mf <local copy> \
     --bed-leveling auto --flow-cali off            # dry run, check the JSON
   ```
   Then look at the plate and run it again with `--plate-clear --yes` at the end.
   `--from-3mf` reads the md5 of the plate from `Metadata/plate_N.gcode.md5` in the local copy. The script
   refuses to start if the printer is not IDLE/FINISH/FAILED. Let the print run to the end (whole print in
   one recording).
6. **Print start with the AMS**, recorder `--label print-ams`:
   ```
   node printer/send.ts project-file <name>.gcode.3mf --plate 1 --ams-mapping "1" --from-3mf <local copy> \
     --plate-clear --yes                             # after taking the first print off the plate
   ```
   `--ams-mapping`: one value per filament of the file, in order; value = `ams_id * 4 + slot` (first AMS:
   0–3), `-1` = not used. If the printer pauses, the mapping is wrong (scope section 4 item 4). If the start
   is refused, try `--url "ftp://<name>"` (two slashes) and note which form worked.
7. **Pause / resume / stop** during a test print (optional): `send.ts pause --yes`, `resume --yes`,
   `stop --yes`.
8. **Filament change in the AMS**, recorder `--label filament-change`: a print that switches slots, or a load /
   unload from the printer's screen. Note what you did and when.
9. **A spool pushed into a slot** (the automatic slot detection of AP-33 depends on it), recorder
   `--label slot-insert`, printer idle. Note the time of every action:
   1. pull a third-party spool out of its slot, wait ten seconds, push it back in;
   2. the same with a spool that carries one of our NFC tags on its flange – does the AMS report anything
      different from a spool without a tag?
   3. the same with an original Bambu spool.

   Look at `tray_exist_bits`, `tray_reading_bits`, `tray_read_done_bits`, `tray_is_bbl_bits` and at the tray's
   `tag_uid`, `remain`, `tray_info_idx` before, during and after, and at what is left of the slot's settings
   from step 4. If a print runs anyway (steps 5 and 6), repeat item 1 during it.
10. **Plate check of the printer** (optional), recorder `--label plate-check`: note `xcam` from `pushall` and
    what the printer's screen offers for the detection of the build plate. With it switched on, start the test
    print once with the `--bed-type` of the plate on the bed (for example `textured_plate`) and once with one
    that does not match. Note what the screen says and which `print_error` / `hms` entries the reports carry.
    The plate must be clear for both starts, as always.
11. **What a slicer sends** (optional): `record.ts --with-requests --label slicer-start`, then start a print
    from OrcaSlicer's device tab in LAN mode – if the printer lets us read the request topic, the slicer's own
    `project_file` lands in the recording.
12. **Camera**: see below.
13. **Scrub** the recordings that should become fixtures:
    ```
    node printer/scrub.ts printer/raw/<file>.ndjson [more files] --out-dir printer/fixtures
    node printer/scrub.ts --check printer/fixtures/*.ndjson
    ```
    All inputs of one run share one mapping (same serial → same placeholder in every file). `--check` fails
    on values from `.env`, IPv4 and MAC addresses and integer IPs, and warns about serial-like tokens. Read the
    output once yourself before committing. Job and file names are replaced too (`--keep-names` keeps them).

Optional cross-check (development plan): `mosquitto_sub` on `8883` with user `bblp`. It verifies the
certificate chain, so it needs the printer's CA file (`--cafile`) – not prepared here.

### Camera (go2rtc)

1. Download go2rtc (MIT, single binary, amd64) from its GitHub releases.
2. `cp camera/go2rtc.yaml.example go2rtc.yaml` next to the binary, replace `ACCESS_CODE` and `PRINTER_IP`.
3. Start `./go2rtc`, open `http://<machine>:1984/` → stream `p2s` → links, or directly
   `http://<machine>:1984/stream.html?src=p2s&mode=webrtc` and `…&mode=mse`. Do not use `mjpeg` (that would
   transcode).
4. CPU load on the home server: `top -p $(pgrep go2rtc)` (or `pidstat -p <pid> 5`), once idle, once with one
   viewer, once with two viewers.

### To verify (protocol uncertainties)

| Item | Implemented as | Source / alternative | Spike B |
| --- | --- | --- | --- |
| Print start URL for a file on the stick | `ftp:///<name>` | BambuLab-P2S-Automation `main.py`; P2S report of bambu-mcp. Its captured log shows `ftp://<name>` → `--url` | Confirmed: `ftp:///<name>` was accepted and the print ran |
| `md5` | from `Metadata/plate_N.gcode.md5`; empty allowed with a warning | bambu-mcp (accepted lower case). Does the P2S check it? | Sent from `Metadata/plate_1.gcode.md5`; whether the printer needs it is still open |
| `ams_mapping` form | one entry per filament, global tray index, plus `ams_mapping2` `{ams_id, slot_id}` | bambu-mcp on a P2S; OpenBambuAPI describes a 5-element right-aligned array instead | Confirmed: `ams_mapping` `[0]` plus `ams_mapping2` `{ams_id 0, slot_id 0}` was accepted |
| External spool in `project_file` | `use_ams: false`, `ams_mapping: [-1]`, `ams_mapping2: [{255, 0}]` | BambuLab-P2S-Automation capture | Confirmed in run 2: accepted, the print ran from the external spool; the report carried `use_ams: false`, `ams_mapping: [-1]`, `ams_mapping2: [{255, 0}]` |
| Bed levelling, flow calibration | `bed_leveling` (bool) + `auto_bed_leveling` 0/1/2; `flow_cali` + `extrude_cali_flag` 0/1/2 | P2S capture shows 2; meaning 0 off / 1 on / 2 auto is our reading | Not examined separately |
| `nozzle_offset_cali: 2`, `cfg: "0"`, `bed_type` | copied from the P2S capture; `bed_type` default `auto` | capture used `textured_plate`; OpenBambuAPI and ha-bambulab `auto` | Not examined separately; the print started with `bed_type` `textured_plate` |
| `ams_filament_setting` fields | exactly the seven of the scope | ha-bambulab/OpenSpoolMan add `setting_id: ""`; bambu-printer-manager adds `slot_id` (`--with-slot-id`) | Confirmed: exactly the seven fields worked; `--with-slot-id` was not needed |
| `extrusion_cali_get` | `filament_id: ""`, `nozzle_diameter: "0.4"` | spoolbuddy, bambu-mcp (MIT); not in OpenBambuAPI. Does the P2S answer a third-party client? | Confirmed: the printer answers; one profile (`cali_idx` 0, `GFG00`) |
| `extrusion_cali_sel` | `tray_id = ams_id*4 + slot`; external `255/0/255`; plus `filament_id`, `nozzle_diameter` | ha-bambulab; not in OpenBambuAPI | Not yet tried |
| `ledctrl` | `led_mode` on/off, `loop_times 0` | ha-bambulab; BambuLab-P2S-Automation sends `on` for "off" (bug there) | Confirmed: `chamber_light` off and on answered success |
| AMS 2 Pro ids | first AMS = `ams_id 0`, trays 0–3 | a P2S report with an AMS 2 Pro (bambu-mcp fixture) shows `id "0"`, module `n3f/0`. AMS HT would have ids from 128 | Confirmed: `ams_id` 0, trays 0–3 |
| AMS 2 Pro report fields | only recorded | it reports drying and humidity fields (`dry_time`, `humidity_raw`, `info`); no drying commands here | Not examined |
| External spool in reports | `vir_slot` (id `"255"`) | P2S reports carry `vir_slot`, older printers `vt_tray` | Run 2: with the external spool loaded `ams.tray_now` shows `"0"` (lower byte only); `device.extruder.info[0].snow` `65280` (0xFF00) identifies the external spool. `vir_slot` itself was not examined |
| Slot occupancy in reports | only recorded (step 9) | `tray_exist_bits`, `tray_reading_bits`, `tray_read_done_bits`, `tray_is_bbl_bits`: neither OpenBambuAPI nor bambu-printer-manager says what they mean; "one bit per slot, bit 0 = slot 0" is our reading of one example | Run 2: the four fields are per-slot bit masks (bit 0 = slot 0), as read. **`tray_is_bbl_bits` mirrors `tray_read_done_bits` and is 1 for third-party spools too: it cannot tell a Bambu spool.** A non-zero `tag_uid` (and `tray_uuid`) does. `tray_reading_bits` is non-zero only while a slot is being read |
| Spool without a Bambu tag in reports | only recorded (step 9) | community captures show `tag_uid` all zeros and `remain: -1` (one report says `0`). No value is known that tells "a tag that is not Bambu's" from "no tag" | Run 1 saw it once: a third-party spool pushed into slot 1 showed `tag_uid` zeros and `remain` -1; `tray_exist_bits` went from `c` to `d`. Confirmed in run 2: after the read the tray shows `tag_uid` all zeros and `remain` -1, also with our NFC tag on the spool; the slot's manual settings are kept |
| Plate detection | not switched by the scripts; `--bed-type` is passed on | OpenBambuAPI lists `xcam.buildplate_marker_detector` and `xcam_control_set` (from X1 captures). No report field for the plate the printer saw is known, nor the error code of a mismatch | `xcam.buildplate_marker_detector` is `true` (plain on/off checkbox on screen). **Confirmed 2026-12-17/18 (`plate-detection-spike`, 3 original Bambu plates):** the P2S compares the front-left marker against the sliced G-code (not `project_file.bed_type`, explaining run 2's non-conclusive test). `device.plate`: Textured PEI `cur_id: "P0101"` (`base` 4, `mat` 1), Engineering Plate `"P0501"` (`base` 11, `mat` 1), Cool Plate SuperTack `"00000"` (`base` 0, `mat` 0, unread even with sticker); never updates in idle on its own. Mismatch pauses at `stg_cur` 11 with `print_error` `83918929` (`0x05008051`, `hms` empty); unread marker pauses with `83918946` (`0x05008062`, `hms` empty). `resume` re-checks; **`command: "ignore"`** skips the warning and continues; `stop` cancels and dismisses the popup. Full P2S macro (`G28 A`, `G90`, `M83`, `G1 Z50 F1800`, `M400 P400`, `M972 S19 P1 T50000`) works in idle over `gcode_line` (`46 s` from halfway down; `M972` alone works in `2.5 s` only near `Z = 50 mm`) |
| Temperatures | `nozzle_temper`/`bed_temper`; fallback decodes `device.extruder.info[0].temp` as target<<16 \| current (marked `*`) | decoding inferred from one sample only | Not examined |
| Partial reports | merged anyway | bambu-mcp saw only full reports (~1/s) on a P2S; scope assumes partial ones | Seen: only full reports, about one per second, in about an hour; partial ones not ruled out, the merge stays |
| Camera path | `/streaming/live/1` on 322 | BambuLab-P2S-Automation `go2rtc.yaml`; forum | Confirmed: `/streaming/live/1` on 322; the report also names the address itself (`ipcam.rtsp_url`) |
| Free space on the stick | `upload.ts info` tries `AVBL` | unknown whether the printer supports it | `AVBL` is not supported (500); the free space is in the report (`ipcam.tl_external_free_kb`, `tl_external_total_kb`) |
| SNI | none (IP host) | Node's `tls.connect()` sends SNI only with `servername`; MQTT.js sets it for host names only | Confirmed: no SNI with an IP host works for MQTT and for FTPS |

### Findings to note

Run on 2026-12-16: the server (Debian 13, Node 24) against the printer. The recordings were scrubbed on 2026-12-17
(step 13: `scrub.ts --check` passed on all 25 files; the host name and the Wi-Fi name were searched for too) and are
in `test/fixtures/printer/`, gzipped, with a README and a guard test (`test/printer-fixtures.test.ts`).

Run 2 on 2026-12-16/17: the same setup; steps 7, 8, 9, 10 and 5 (step 4b was skipped: the owner has no third-party
spool with a K profile of its own). All AMS slot settings were restored and checked by a final `pushall`; the
external slot was left as PETG, because PETG is now loaded there. Its recordings are scrubbed and stored the same way.

- [x] Printer settings switched on (LAN Only, developer mode, Liveview), stick inserted: all on; stick FAT32,
      about 115 GiB
- [x] Firmware confirmed by `get-version` (table above): yes, all three as expected
- [x] `report` messages arrive; rate; full or partial reports: yes; about one per second; full reports only, no
      partial ones
- [x] `pushall` returns the full state (number of keys): yes, 99 keys in `print`
- [x] Recordings saved (file labels): `session`, `filament-setting`, whole print `print-ams`; run 2:
      `pause-resume-stop`, `filament-change`, `slot-insert`, `plate-check`, whole print `print-external`,
      plus one capture per command sent
- [x] Filament change through the screen (step 8, run 2): the screen showed its normal load / unload assistant. The
      unload of slot 0 took about 65 s (`ams_status` 0, 258..260, 0; `tray_now` 255 at the end), the load of slot 3
      about 155 s (`ams_status` 0, 261..263, 768). `ams_select_slot` answered `success` both times;
      `ams_change_filament` answered `success` for the unload and `fail` (`errno` 0) for the load, which went on
      anyway. `gcode_state` stayed `FAILED` and `stg_cur` -1 throughout
- [x] MQTT.js: TLS without verification and no SNI worked; reconnect seen (if the connection dropped): yes, it worked;
      no reconnect was seen
- [x] FTPS with basic-ftp: TLS version control channel TLSv1.2 (vsFTPd 3.0.5), data channel TLSv1.3; session
      reused no, and it still works; upload time and speed 708 KiB in 0.2 s; size check ok; `553` without stick /
      outside the root: `553 Could not create file` for a path outside the root of the stick (no run without a
      stick); `AVBL`: unknown to the printer (500) – the free space is in the report (`ipcam.tl_external_free_kb`
      and `tl_external_total_kb`)
- [x] `project_file` external spool (run 2): `use_ams: false`, `ams_mapping: [-1]`, `ams_mapping2: [{255, 0}]`, URL
      `ftp:///<name>`, `md5` from `Metadata/plate_1.gcode.md5`, accepted with SUCCESS; RUNNING after 1.5 s; the print
      ran from the external spool and finished after about 16.5 min including the air purification (below). Whether
      the `md5` is needed is still open. A first start while the load purge of the external spool was still running
      (`ams_status` 263) was refused: `result` FAIL, `reason` "ERROR STATE", `err_code` 84033549. After the purge
      (`ams_status` 768) the same start worked. The air purification at the end of the print (`stg_cur` 66) kept
      `gcode_state` RUNNING at 64 % for about 3 min before FINISH and 100 %
- [x] `project_file` with AMS: mapping used, accepted, started: URL `ftp:///<name>`, `md5` from
      `Metadata/plate_1.gcode.md5`, `ams_mapping` `[0]` plus `ams_mapping2` `{ams_id 0, slot_id 0}`, `bed_type`
      `textured_plate`; answered SUCCESS, RUNNING within seconds, finished after about 15 min (the slicer said
      17 min), print fine. Whether the `md5` is needed is still open
- [x] `ams_filament_setting` on slot 3 (`ams_id` 0, tray 2, a third-party TPU spool): answer success, read back in
      `pushall`: the next report shows all values and the printer's screen showed Generic PLA in orange (needed
      `--with-slot-id`? no; no `slot_id`, no `setting_id`). Written back to TPU-AMS 161616 `GFU98` 200–250 the same
      way; `cali_idx` stayed -1 (recording `filament-setting`)
- [ ] `extrusion_cali_get`: answered? number of profiles: yes, one profile (`cali_idx` 0, `GFG00`);
      `extrusion_cali_sel`: not yet tried (step 4; only with a third-party spool that has a fitting K profile of
      its own; open: whether `cali_idx` -1 can be set back; run 2 skipped it: no such spool, the screen's own
      `extrusion_cali_sel` with `cali_idx` -1 was answered `success`)
- [x] Pause / resume / stop (step 7, run 2), all three answered SUCCESS with `err_code` 0. Pause: `gcode_state`
      PAUSE after 1.2 s, `mc_print_stage` 3, `nozzle_target_temper` 40 after 2.5 s (the bed stays heated). Resume:
      RUNNING after 0.8 s, `mc_print_stage` 2 after 1.8 s, `nozzle_target_temper` 255 after 4.9 s. Stop: `gcode_state`
      FAILED after 2.3 s; the heaters were switched off only after about 18 s; `mc_percent` and `layer_num` reset to 0
      after about 19 s; `print_error` and `fail_reason` become 50348044 (the code of a stopped print, after about 19
      and 20 s). The filament stays loaded after a stop (`tray_now` unchanged). A transient `hms` entry during the
      nozzle cleaning stage cleared itself after about a minute. What the screen said was not observed
- [x] Spool pushed into a slot (step 9, run 2). Per-tray `state` sequence: 10 (empty), 1 / 17 (inserted), 5 / 21
      (reading), 27 (read, fill-level estimation), 11 (idle, ready). A pulled slot is cleared at once (bits and
      state); `tray_exist_bits`, `tray_read_done_bits` and `tray_is_bbl_bits` drop together.
      Third-party spool without a tag, extruder empty: `tray_reading_bits` is set about 2.5 s after the push, the
      read is done after about 21 s and the slot's old manual settings come back (`tag_uid` zeros, `remain` -1); the
      same after a manual re-read from the screen (about 20 s, settings kept all along). While another slot is loaded
      in the extruder (`tray_now` 3) no RFID read happens (`tray_reading_bits` stays 0): done and `tray_is_bbl_bits`
      are set after about 1 s, the old settings return with `remain` 0, then -1 after 2 s; the screen's manual re-read
      says that a filament is loaded. The same during a running print: no read, `state` 3, 27, 11, `remain` back to
      -1 after about 7 s, manual re-read disabled on the screen. Our NFC tag on the flange, slot 1, in both
      orientations (0 and 180 degrees): no difference from a spool without a tag (read of about 23 s, `tag_uid`
      zeros, `remain` -1); the AMS does not see our tag. Original Bambu spool (PETG Matte): read of about 16 s, then
      `tag_uid` (16 hex), `tray_uuid` (32 hex), `GFG03` and the name filled in; `remain` stays -1 while the AMS
      rotates the spool to estimate the fill level (`state` 27, seen by the owner), 73 after about 34 s, `state` 11
      after about 36 s. Which field tells a Bambu spool: see "Slot occupancy in reports" above
- [x] Plate check (step 10, run 2 + `plate-detection-spike` on 2026-12-17/18, recording `plate-detect`):
      `xcam.buildplate_marker_detector` `true`. Run 2's `--bed-type cool_plate` override on a Textured PEI file was
      inconclusive because the P2S checks against the sliced G-code, not `project_file.bed_type`. Tested 3 original
      Bambu plates: Textured PEI → `device.plate` `cur_id` `"P0101"` (`base` 4, `mat` 1); Engineering Plate →
      `"P0501"` (`base` 11, `mat` 1); Cool Plate SuperTack (also with high-contrast sticker) → `"00000"` (`base` 0,
      `mat` 0). Swapping plates in idle never updates `device.plate` on its own. Real mismatch (Textured PEI file on
      Engineering Plate) pauses at `stg_cur` 11 with screen `Warning [0500-8051 202917]` and `print_error` /
      `fail_reason` `83918929` (`0x05008051`), `hms` empty; unread marker (SuperTack) pauses with
      `Warning [0500-8062 203817]` and `print_error` / `fail_reason` `83918946` (`0x05008062`), `hms` empty.
      `stop` (hold-to-cancel on the panel) cancels and dismisses the popup; `resume` re-runs detection;
      `command: "ignore"` skips the warning and continues printing (`RUNNING` within `0.6 s`). The P2S's internal
      macro (`chamber_light` on, then `G28 A`, `G90`, `M83`, `G1 Z50 F1800`, `M400 P400`, `M972 S19 P1 T50000`)
      works over MQTT `gcode_line` in idle (`46 s` from halfway down, `"00000"` → `"P0501"`; `M972` alone works in
      `2.5 s` only when Z is already near 50 mm; lower down the front-left marker is outside the camera FOV)
- [x] Camera in the browser through go2rtc (WebRTC / MSE), codec shown in go2rtc: `rtsps` on 322
      `/streaming/live/1` through go2rtc 1.10.0 (`rtspx`); H.264 High 4.1, 1080p, about 1.8 Mbit/s, passed
      through; WebRTC and MSE both smooth with minimal delay; CPU load idle / 1 viewer / 2 viewers: about 3 % /
      4 % / 6 % of one core on the N150, 40 MB memory
- [x] Deviations from scope section 4 (write them back there in step 0.6): full reports only (the scope assumes
      partial ones); `AVBL` not supported; during the print the reports carried `ledctrl` answers with `fail` for
      `chamber_light2` and `column_light` (not sent by us, source unknown). Written back with the findings of both
      runs in PR 67 and PR 70 of the main repository (scope section 4, `docs/HARDWARE.md`)

---

## Spike C – NFC reader (AP-02)

Runs on the Debian 13 server with the **ACR1552U-M1** (USB, PC/SC). Debian 13 ships `pcscd` 2.3.3,
`libacsccid1` 1.1.12, `pcsc-tools` 1.7.3, `python3-pyscard` 2.2.2.

### Command line first

The Ansible role `nfc` (in `deploy/ansible/`) installs `pcscd`, `libacsccid1`, `pcsc-tools` and a polkit rule
that lets members of the group `pcsc-access` use pcscd over SSH. Run the playbook with
`-e '{"nfc_access_users": ["<your login>"]}'`, then log in again. Fallback only: `sudo` in front of the commands.

```
lsusb | grep -i 072f          # ACS vendor id; note the product id
pcsc_scan                     # Ctrl+C to stop
```

- A detected reader shows up by name with index; **the M1 appears as TWO readers** (the acsccid 1.1.11 release
  notes: multi-slot, the second interface is a SAM slot). Seen on the server (2026-12-16):
  `ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] (<serial>) 00 00` /
  `ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader SAM] (<serial>) 01 00` – the numbers at the end can swap
  (see the server run below), so only the name tells the slots apart
- With an NTAG215 on the reader, `pcsc_scan` shows "Card inserted" and an ATR like
  `3B 8F 80 01 80 4F 0C A0 00 00 03 06 03 00 03 00 00 00 00 68` (PC/SC storage card, `00 03` = MIFARE
  Ultralight family, which NTAG reports as – ACR1552U reference manual 5.3.8). Seen on the server: exactly this
  ATR
- Which driver claimed the reader: `ls /usr/lib/pcsc/drivers/`, and `journalctl -u pcscd -b` or
  `sudo systemctl stop pcscd.socket pcscd && sudo pcscd -f -d` (foreground debug; Ctrl+C, then
  `sudo systemctl start pcscd.socket`) – look for `ifd-acsccid.bundle` vs `ifd-ccid.bundle`. Seen on the server:
  `ifd-acsccid.bundle`, the only driver the role installs
- "Access denied" / "Failed to establish context" over SSH: not in the group `pcsc-access` yet, or not logged in
  again after the playbook (`id` shows the groups).

### Python variant (`pyscard`)

```
sudo apt install python3-pyscard          # if the role did not install it
cd spikes/nfc/py
python3 -m unittest -v                    # pure tests, no reader needed
python3 openspool.py readers              # lists readers with index and which one would be used
python3 openspool.py uid                  # UID, ATR, GET_VERSION (NTAG215 = storage size 11h)
python3 openspool.py write --type PLA --color FFAA00 --brand Generic --min-temp 190 --max-temp 220
python3 openspool.py read
python3 openspool.py dump                 # all pages, for the notes
python3 openspool.py watch                # tag on/off, reader unplugged/plugged
```

Reader choice: by default the one reader whose name contains "PICC" or "CL" and not "SAM". If that is not
exactly one, the script stops and prints the list; then use `--reader <index or part of the name>` (before the
command, e.g. `python3 openspool.py --reader 0 uid`). If `FF B0`/`FF D6` fail (status word printed), retry with
`--passthrough` (native NTAG commands through `FF 00 00 00`, needs reader firmware ≥ 1.05.00).

### Node variant (`nfc-pcsc`)

Written against the documented API without a reader; on 2026-12-16 it built and worked on Debian 13 with Node 24
(server run below).

```
sudo apt install build-essential python3 libpcsclite-dev
cd spikes/nfc/node
npm install                               # builds @pokusew/pcsclite – note errors verbatim
node openspool.ts readers
node openspool.ts uid
node openspool.ts write --type PLA --color FFAA00 --brand Generic --min-temp 190 --max-temp 220
node openspool.ts read
node openspool.ts watch
```

Same reader rules (`--reader <index or part of the name>`); indexes here follow the order in which nfc-pcsc
reported the readers – prefer the name.

Both variants never write pages 0–3 (UID, lock bytes, capability container) or the lock/configuration pages, and
refuse tags whose capability container is missing or read-only or that have lock bits set. Content: one NDEF
record `application/json` with the OpenSpool fields, 148 bytes, pages 4–40 of an NTAG215.

### Results

On the server, 2026-12-16 (details in "Run on the server" below; the Windows pre-run is separate).

| | Python (`pyscard`) | Node (`nfc-pcsc`) |
| --- | --- | --- |
| Installs / builds (yes/no, error) | Yes: `python3-pyscard` 2.2.2 from Debian | Yes, with Node 24 after `apt install build-essential python3 libpcsclite-dev` |
| `readers`: both slots listed, right one chosen | Yes, PICC chosen by name | Yes; PICC was index 1 there from the start |
| UID read | Yes, 7 bytes; `GET_VERSION` = NTAG215 | Yes |
| Write works | Not tried on the server (done on Windows) | Yes: PETG, `00AAFF`, 230–250 °C |
| Read back works | Yes: the record written on Windows, and the one written with Node | Yes |
| Phone reads it (app, what it shows) | Done in the Windows pre-run | Not tried |
| Hot-plug: unplug and replug during `watch` | Comes back without a restart, **but the slot numbers swapped** | Not noted |
| Needed `--passthrough`? | No | No |

### Findings to note

- [x] Minimal Debian 13 amd64, `pcscd` running (`systemctl status pcscd.socket`): yes, set up by the role `nfc`
- [x] `pcsc_scan` detects the reader; both reader names: see "Command line first"; driver: `ifd-acsccid.bundle`
- [x] UID of an NTAG215 (only the length matters for the notes, e.g. 7 bytes): 7 bytes
- [x] OpenSpool data written and read back with the phone (app, platform): in the Windows pre-run (NFC Tools)
- [x] `nfc-pcsc` builds on Debian with Node **24**: yes. Both libraries work; the choice (B8) belongs to AP-30
- [x] Unplug and replug: what each variant prints, does it recover without a restart: the reader comes back
      without a restart, but with the slot numbers swapped
- [x] Anything that contradicts scope section 4 item 8: nothing contradicts it; added there: the contactless slot
      is chosen by its name, never by its index

### Pre-run on Windows 11 (2026-12-15)

Before the server was there: the Python variant on the development machine – Windows 11, Python 3.12,
`pyscard` 2.3.2 from pip, Windows' own CCID driver ("Microsoft Usbccid-Smartcard-Leser (WUDF)", no ACS driver
installed), the owner's ACR1552U-M1 and a factory-new NTAG215 sticker. What depends on the reader and the tag holds
on Debian too; drivers, reader names under `pcscd` and the Node variant are still for the server.

| | Result on Windows |
| --- | --- |
| `readers` | Two readers: `ACS ACR1552 1S CL Reader PICC 0` and `ACS ACR1552 1S CL Reader SAM 0`; the default choice took the PICC one |
| ATR | `3B 8F 80 01 80 4F 0C A0 00 00 03 06 03 00 03 00 00 00 00 68`, as expected above |
| UID | 7 bytes |
| `GET_VERSION` through pass-through | `00 04 04 02 01 00 11 03` = NTAG215 – pass-through works on this firmware |
| New sticker | CC `E1 10 3E 00` (496 bytes, read/write), empty NDEF TLV `03 00 FE`, static and dynamic lock bytes 0 |
| Write, read back | Works with `FF D6` / `FF B0`, no `--passthrough` needed: 148 bytes on pages 4–40 |
| Phone | Shows the `application/json` record with the OpenSpool data as expected (NFC Tools) |
| Hot-plug during `watch` | Unplug reports both readers gone; after replugging both come back and the next tag is read, without a restart |

Found on the way:

- **`pyscard` 2.3.2: the connection of `CardRequest.waitforcard()` did not work** outside the function
  (`connect()` succeeded, the next `getATR()` raised "Card not connected"). `reader.py` now waits with the
  request and opens a connection of its own. Debian 13 ships `pyscard` 2.2.2; the fix works either way.
- **The SAM slot reports a "card" with an empty ATR** whenever the reader is plugged in, and connecting to it fails
  (`0x80100066`, card not responding). The bridge must watch only the contactless slot, never every reader.
- `dump` reads one page past the end of an NTAG215 (page 135); the reader returns page 0 again there (roll-over).

### Run on the server (2026-12-16)

Debian 13 (kernel 6.12) on the MINIX Z150-0dB, the role `nfc` applied, the same reader and tags as on Windows.

- **USB and driver:** `lsusb` shows `072f:2303` "ACR1552"; pcscd uses `ifd-acsccid.bundle` (the only driver the
  role installs); no kernel NFC module is loaded, so nothing claims the reader first.
- **Two readers** in `pcsc_scan`: `ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader PICC] (<serial>) 00 00` and
  `ACS ACR1552 1S CL Reader [ACR1552 1S CL Reader SAM] (<serial>) 01 00`. The NTAG215 gives the ATR
  `3B 8F 80 01 80 4F 0C A0 00 00 03 06 03 00 03 00 00 00 00 68`, as on Windows. pcscd logs "PowerUp failed" for
  the SAM slot: no SAM is inserted, expected.
- **Python** (`python3-pyscard` 2.2.2 from Debian, with the `waitforcard()` fix of the pre-run): `readers` lists
  both and picks the PICC slot, `uid` gives 7 bytes and `GET_VERSION` = NTAG215, and `read` returns the OpenSpool
  record written on Windows.
- **Hot-plug on Linux: after replugging, the slot numbers swapped** – the PICC slot became `01 00`, the SAM slot
  `00 00` – and the reader came back without a restart. In the Node variant the PICC slot was index 1 from the
  start. **So the bridge picks the slot by its name (PICC), never by its index or number** (now in scope
  section 4 item 8).
- **Node** (`nfc-pcsc`) builds on Debian 13 with Node 24 after `sudo apt install build-essential python3
  libpcsclite-dev`; `readers`, `uid`, `write` and `read` work. A record written with Node (PETG, `00AAFF`,
  230–250 °C) read back correctly with Python.
- Both libraries work on the server. Which one the bridge uses (B8) is decided in AP-30, not here.

---

## Spike D – OrcaSlicer's command line (AP-05)

For phase 5, slicing on the server (scope module 8). Runs on Debian 13: first in WSL – done on 2026-12-15, results
below – then on the server, for the time on the N150 and a start on the printer.

### Steps

In WSL, a Debian of its own that can be thrown away afterwards (`wsl --unregister orca-spike`); other
distributions stay untouched:

```
wsl --install Debian --name orca-spike --no-launch --web-download
wsl -d orca-spike -u root                     # root, no account needed
```

On the server the same commands with `sudo`. From `spikes/`:

```
node slicer/make-test-models.ts /tmp/models   # any machine with Node 24; copy the three STLs over
bash slicer/setup.sh                          # packages, OrcaSlicer 2.5.4 (checksum), data folder
bash slicer/slice.sh /tmp/models/tee.stl /tmp/out/tee
bash slicer/slice.sh /tmp/models/tee.stl /tmp/out/x90 --rotate-x 90
bash slicer/slice.sh /tmp/models/tee.stl /tmp/out/face --ground-face-point 20,0,32.5
bash slicer/set-bed-type.sh /tmp/out/tee/tee.gcode.3mf "Textured PEI Plate" /tmp/out/tee-pei.3mf
THUMBNAILS=1 bash slicer/slice.sh /tmp/out/tee-pei.3mf /tmp/out/tee-pei
bash slicer/slice.sh /tmp/models/bigball.stl /tmp/out/bigball
```

`slice.sh` runs without network (`unshare -n`, needs root; `NETWORK=1` allows it). The owner's own presets: copy
the files of `%APPDATA%\OrcaSlicer\user\default\{machine,process,filament}` to the same folders below
`/var/lib/orca-spike/user/default/` and name them in `MACHINE`, `PROCESS` and `FILAMENT`.

### Findings in WSL (2026-12-15)

Debian 13 in WSL 2, on the development machine (20 threads). OrcaSlicer 2.5.4, released on 2026-12-14 – the
version on the owner's desktop. Where the behaviour was not documented, `src/OrcaSlicer.cpp` and
`src/libslic3r/PresetBundle.cpp` of that release were read (AGPL: for behaviour only, nothing copied).

- **No display needed.** Slicing runs in a clean environment without `DISPLAY`, `WAYLAND_DISPLAY` or
  `XDG_RUNTIME_DIR`, and without any network (`unshare -n`).
- **But a desktop library stack,** although no window opens: the binary links GTK 3, WebKitGTK 4.1, GStreamer,
  libsoup 3, libsecret, Wayland, X11 and OpenGL; the AppImage brings only FFmpeg, Python and a few small
  libraries. 201 Debian packages, about 730 MB, plus 640 MB for the unpacked OrcaSlicer. Xvfb and Mesa for the
  pictures add 16 MB. The AppImage is unpacked once, so no FUSE.
- **The command line resolves `inherits` itself (B18)** – the bridge does not have to flatten presets. Conditions:
  - the system profiles lie in `<data folder>/system`: the `.opc` files from the AppImage, as the GUI copies them
    there on its first start;
  - a user preset is found only as a file in `<data folder>/user/default/{machine,process,filament}`, and only
    with a `version` field. Without it the preset is skipped ("invalid version", in a log file only) and the run
    ends with the misleading "The input preset file is invalid and can not be parsed" (return code -5);
  - a filament preset needs `filament_id`, or `tray_info_idx` stays empty in `slice_info.config`.

  So the user folder from the desktop, kept by git (B17), should work as it is – to be confirmed with the owner's
  real presets.
- **The printer's model id is missing – a bug in 2.5.4.** The command line looks for it in
  `resources/profiles/BBL/machine_full/<printer_model>.json`, a file that the packing of the profiles into `.opc`
  removed, and writes `printer_model_id=""` into `slice_info.config`. `setup.sh` adds that file with `N7` (the
  P2S); then the id is right. Whether the printer cares is open; the pre-flight (AP-23) reads it. Worth
  reporting upstream.
- **The plate type only through a 3MF.** No option sets it (`--curr_bed_type`: "Invalid option"), and a preset
  cannot carry it. The plate of a 3MF given as input can: `<metadata key="bed_type" value="Textured PEI Plate"/>`
  in `Metadata/model_settings.config` (`set-bed-type.sh`). It matters: PLA got a bed of 55 °C on the textured PEI
  plate and 35 °C on the cool plate. So the bridge hands OrcaSlicer a 3MF, not the bare STL.
  **Corrected (measured again with the 2.5.4 AppImage):** the command line turns every setting key into an option
  with hyphens for underscores, and only `--curr_bed_type` was tried. `--curr-bed-type "Textured PEI Plate"` gives
  `bed_type` `textured_plate` and a bed of 55 °C for PLA; without it `cool_plate` and 35 °C; an unknown value ends
  the run (exit 254). So the bridge passes the option with the STL, and `set-bed-type.sh` is not needed for the
  plate type. Still true: without the option the command line takes Cool Plate whatever the printer (upstream
  PR 15598 would change that default).
- **Turning:** `--rotate-x`, `--rotate-y` and `--rotate` (about Z), in degrees, applied in the order given.
  **Without `--ensure-on-bed`, what a turn moves below the bed is cut off without a warning:** the tee turned by
  90° about X came out 5 mm high instead of 10. With it, right.
- **Laying on a face:** `--ground-face-point X,Y,Z` lays the model on the face of its hull that contains the point
  (model coordinates) – the "tap a face" of the slicing view. `--inspect-mesh` lists those faces with normal,
  area and centre as JSON; there are also `--ground-face-normal` and `--ground-largest-face`.
- **Output:** a `.gcode.3mf` with `Metadata/plate_1.gcode` and its `.md5`, `slice_info.config` (time, grams,
  filament), `plate_1.json` and `plate_1.statistics.json` (`--export-statistics`); next to it `result.json`
  (Linux only) with return code, error text and warnings – what the bridge would read. `--strict` makes warnings
  fail the run, `--mstpp` limits the seconds per plate (never reached here), `--pipe` reports progress.
- **Preview (B19):** the G-code marks every section (`; FEATURE: Outer wall`, `Support`, `Support interface`,
  …), so the bridge can take walls and supports from it. Pictures: without a display the 3MF gets none ("OpenGL
  context unavailable; skip thumbnail generating"); with Xvfb and Mesa (`THUMBNAILS=1`) five, `plate_1.png` among
  them. They show the model, not its supports. So: pictures for the printer's screen and the job list, the
  G-code for the check step.
- **Time and memory** on the development machine – not the N150, whose cores are much slower:

  | Model | Triangles | Print time | All threads | 4 threads | Memory |
  | --- | --- | --- | --- | --- | --- |
  | `tee.stl` | 36 | 30 min | 0.7 s | – | 0.34 GB |
  | `mushroom.stl` | 159,212 | 42 min | 1.9 s | 2.5 s | 0.43 GB |
  | `bigball.stl` | 808,212 | 2 h 34 min | 7.8 s | 8–11 s | 0.86 GB |

  The G-code of `bigball.stl` is 24 MB (14 MB in the 3MF): the preview has to be thinned out, as planned.

### Still open: on the server and at the printer

- [x] `setup.sh` on the server; packages and space as above? Yes (2026-12-16): `setup.sh` ran without errors;
      the packages took 565 MB, OrcaSlicer 642 MB in `/opt/orca-spike`
- [ ] The time on the N150 for the three test models and two real models of the owner – the test models done
      (below), the owner's real models open
- [ ] The owner's own presets from the desktop, copied or kept by git (B17), slice as they are
- [ ] A file sliced here, uploaded and started with spike B (`upload.ts put`, `send.ts project-file`): does the
      printer accept it – with and without pictures, with an empty `printer_model_id` and with `N7`?
- [ ] Decided: pictures (Xvfb and Mesa, 16 MB) or none

On the server (2026-12-16), Intel N150, all threads, without Xvfb:

| Model | Run | Time | Memory |
| --- | --- | --- | --- |
| `tee.stl` | as it is | 1.06 s | 0.32 GB |
| `tee.stl` | turned by 90° about X | 0.61 s | 0.30 GB |
| `bigball.stl` | as it is (print time 2 h 34 min, 431 support sections) | 13.06 s | 0.76 GB |

No pictures in the 3MF ("no OpenGL context"), as expected without Xvfb.

---

## Spike E – OrcaSlicer plug-in (AP-03, addition)

> **The product is `orca-plugin/` at the top of this repository** (AP-37, 2026-12-18): this spike's code stays
> here unchanged as the record of the live tests.

The slots server runs on the server at the printer (or anywhere with `--fixture`), OrcaSlicer on the development
machine. Nothing is printed; the only message to the printer is `pushall` after each connect.

**Goal:** an OrcaSlicer Python plug-in sets the filament list of the bridge printer preset from the AMS slots the
bridge reports – live, while OrcaSlicer runs – so the owner no longer picks the filaments by hand. Bambu's
network plug-in stays out (the owner's decision). Colours per slot are a nice-to-have.

> **Live test (2026-12-17):** spike E's own preset sync (the script capability on its own, with the Bambu
> network plug-in out) was not tried separately; the live test ran spike E2, which includes this capability and
> OrcaSlicer's own AMS sync (see "Findings to note (E2)"). Spike E's live test is superseded by E2 where E2
> covers it; the items below that only E can answer stay open.

How it works: `orca-plugin/slots-server.ts` stands in for the bridge's `GET /api/printer` (same shape as
`PrinterSnapshot` in `src/shared/printer.ts`, same `Authorization: Bearer <token>`) until the bridge reads the
printer itself (phase 1); the plug-in then talks to the bridge unchanged. The plug-in
`orca-plugin/bonzai_filament_sync.py` polls it and, when the AMS changed, selects one filament preset per occupied
slot, in slot order (AMS A1–A4, then the external spool), through `orca.host.preset.filament.begin_update`. Per
slot it takes, in this order: (1) the preset the bridge names (`slicer_preset`, a proposed field), (2) the presets
with the spool's filament id (`filament_id` = Bambu's `tray_info_idx`, a proposed field; the user's own presets
before system presets; the slot's current preset if it is one of them), (3) a `Generic <material>` preset;
otherwise the slot stays as it is and the reason is logged. Only presets the slot's dropdown offers count
(compatible with the active printer and visible).

### Steps

1. Optional dry run without a printer, on any machine:
   ```
   node orca-plugin/slots-server.ts --fixture orca-plugin/fixtures/p2s-report.json --key <test key>
   curl -H "Authorization: Bearer <test key>" http://127.0.0.1:8790/api/printer
   ```
   (`curl.exe` in PowerShell.) The fixture holds the AMS as seen on 2026-12-16 and is read again on every request:
   edit a tray in a copy of it to simulate a spool change. A file with a ready snapshot
   (`orca-plugin/fixtures/p2s-snapshot.json`) works too, and can carry a `slicer_preset` per tray to try rule 1.
2. With the printer, on the server (uses `spikes/.env` as spike B):
   ```
   node orca-plugin/slots-server.ts --key <test key>
   ```
   It prints the addresses to type into the plug-in and one line per change of the AMS, with the time. Port 8790
   must be reachable from the development machine; open it only for the test if the server's firewall blocks it.
3. In OrcaSlicer 2.5.4: *File → Plugins*, install a local plug-in and pick
   `spikes/orca-plugin/bonzai_filament_sync.py` (button label not confirmed; the dialog's action is
   `install-local`). OrcaSlicer copies the file to `%APPDATA%\OrcaSlicer\orca_plugins\bonzai_filament_sync\`.
   It asks for **threads** at load: allow (without it there is no background sync, only *Run*). Activate the
   plug-in if it is not active.
4. Its *Config* tab (a JSON editor): set `bridge_url` (`http://<server address>:8790`) and `key` (the test key);
   `printer_preset_match` (default `Bridge`) must be part of the printer preset's name (`Bambu Lab P2S Bridge`);
   `poll_seconds` (default 5), `include_external_spool` (default `true`), `apply_on_start` (default `true`).
   Save. The config stays in OrcaSlicer's data folder, never in the repository. **Pitfall (seen 2026-12-17):** the
   config is saved only as a complete, valid JSON document, in the Config tab of the capability **Bonzai filament
   sync** (the printer agent reads that config; its own is empty). A fragment is silently not saved (no
   `orca_plugins\config.json` appears), the agent then logs `no bridge_url in the config`, and OrcaSlicer's sync
   answers "There are no filaments on the printer".
5. Its *Permissions* tab: add the network target `http://<server address>:8790`. Without it the first request is
   refused, and OrcaSlicer offers the permission in a prompt afterwards (see "To verify").
6. Select the printer preset **Bambu Lab P2S Bridge** (select it again if it is already active): the plug-in
   reads the preset list and syncs. Or run the capability **Bonzai filament sync** (Plugins dialog or the speed
   dial): a small window shows per slot the AMS position, the spool, the preset and the result; *Sync now*
   repeats.
7. Then: swap a spool in the AMS; change a slot by hand (it must stay until the AMS changes); open a project (it
   keeps its list until the AMS changes); *File → New project*; a project with fewer and one with more filament
   slots than spools.

### What to look at

- `%APPDATA%\OrcaSlicer\log\python_<date>_<pid>.log`: every line of the plug-in starts with
  `[bonzai-filament-sync]` – the OrcaSlicer version, language and stealth mode at the first event, each sync
  with its reason, one line per slot (rule, preset, result, reason), problems with the bridge once each. Python
  errors of the plug-in land there too.
- `%APPDATA%\OrcaSlicer\log\debug_<date>_<pid>.log.0`: OrcaSlicer's own lines about loading the plug-in
  (`PluginManager`, permissions, `on_lifecycle_event ... threw`).
- The filament list in the sidebar, OrcaSlicer's notifications (top right), any dialog about unsaved changes.
- The slots server's console: requests (`GET /api/printer -> 200`) and the AMS lines with their times.

### To verify (plug-in API of OrcaSlicer 2.5.4)

Sources: the release's sources at tag `v2.5.4` (read for the API only, AGPL-3.0, nothing copied), strings in the
installed `OrcaSlicer.dll`, and community plug-ins (the MIT one as a pattern; the GPL ones only for which calls
exist).

| Item | Relied on as | Source | Confidence |
| --- | --- | --- | --- |
| Install | a single `.py` with a PEP 723 block (`# /// script`, `[tool.orcaslicer.plugin]` with `name` required); copied to `orca_plugins/<file stem>/`; one `.py` per folder; a file dropped there by hand is found but not enabled | `PluginLoader.cpp` `install_plugin`, `PluginFsUtils.cpp` `parse_pep723_toml`, `PluginDescriptor.hpp` | source |
| Plug-in shape | `@orca.plugin` on a subclass of `orca.base` whose `register_capabilities()` calls `orca.register_capability(cls)`; the capability subclasses `orca.script.ScriptPluginCapabilityBase` with `get_name()` and `execute()` | `PythonPluginBridge.cpp`, `sandboxes/orca_preset_*_demo.py`; DLL strings | source |
| Permissions | `orca.request_permissions(threading=True)` in `register_capabilities` → one prompt at load; network is audited per URL; a request off the UI thread without a grant is refused and a Yes/No prompt is posted, its grant saved | `PythonPluginBridge.cpp`, `docs/HLSD/plugin-permissions.md`. The MIT example says a runtime answer is not saved for a local plug-in – contradicts the doc | source; runtime prompt unclear |
| Config | `get_default_config()` returns a dict, `get_config()` a JSON string; edited in the dialog's *Config* tab | `PythonPluginBridge.cpp` | source |
| Logging | `sys.stderr` is teed to `log/python_*.log` | `PythonInterpreter.cpp` `install_python_stderr_redirect` | source |
| Filament ids | 2.5.4's profiles carry OrcaSlicer's `OF…` ids, not Bambu's `GF…`; rule 2 also matches the id `resources/printers/bambu_filament_ids.json` maps a `GF…` id to | `docs/HLSD/filament_id.md`, installed `BBL` bundle | source and install |
| Reading presets | `orca.host.preset_bundle()`: `current_printer_preset().name`, `current_filament_preset_names()` (the slots), `filaments.size()`/`preset(i)` with `name`, `is_user()`, `is_compatible`, `is_visible`, `is_default`, `config_value(key)` (serialized string) – read on the UI thread only | `PluginHostPresets.cpp`, `PluginHostApp.cpp`; the demo reads them on the UI thread on purpose | source |
| UI-thread probe | `orca.host.app_info()` raises off the UI thread (also gives `stealth_mode`, `language`) | `PluginHostApp.cpp` `require_main_thread` | source |
| Setting a slot | `orca.host.preset.filament.begin_update(slot, name)` (1-based) selects the preset for the slot through the normal UI flow; nothing staged, so no `commit()`; blocks the calling thread, never call it on the UI thread; may show the unsaved-changes dialog; `ValueError` if the slot's dropdown does not offer the name, `IndexError` for a slot out of range, `RuntimeError` if the user cancels | `PluginHostPresets.cpp`, `docs/HLSD/preset-plugin-api.md` | source |
| From our own thread | `begin_update` from the plug-in's poller thread, not only from the Script worker: the code checks only "not the UI thread" | `PluginHostUi.cpp` `run_on_ui_blocking`; the doc says "valid only on that worker" | source, not the doc |
| Count of slots | no call adds or removes filament slots (OrcaSlicer's own sync can: spike E2) | no binding in `src/slic3r/plugin` | source |
| Colour | no call sets a slot's colour (it is project config, `filament_colour`); the plug-in uses `set_slot_color` if a later version offers it; OrcaSlicer's own sync sets it (spike E2) | no binding in 2.5.4; name from a community plug-in | source |
| Events | `on_lifecycle_event(event, ctx)`; `PresetSelected` (`ctx.msg` = `printer`/`filament`, `ctx.name`) from `Tab::select_preset`, `NewProject`, `ProjectOpened`, `PresetSaved` – on the UI thread | `PythonPluginBridge.cpp`, `Tab.cpp`, `Plater.cpp` | source |
| Status window | `orca.host.ui.create_window(html=…, on_message=…, on_close=…)`; page: `orca.postMessage`, `orca.onMessage`, `orca.close()`; `on_message` on the UI thread | `PluginHostUi.cpp`, demo | source |
| Notifications | `orca.host.ui.push_notification(orca.host.ui.NotificationLevel.…, text)` from any thread | `PluginHostUi.cpp` | source |
| Live test 2026-12-17 | confirmed in E2 (OrcaSlicer 2.5.4, stealth mode on, no Bambu plug-in): install from *File → Plugins → Install local plugin*, thread permission asked and granted, the network target added by hand in the *Permissions* tab, the config saved only as complete JSON; the capability dialog and the log lines as described | live | confirmed |
| `tray_now` | `254` = external spool, `255` = nothing loaded | OpenBambuAPI; not seen on the P2S | assumption |

### Findings to note

Live test 2026-12-17 (spike E2's run; the script capability's own preset sync was not tried separately):

- [x] Install from the Plugins dialog worked; label of the button: **File → Plugins → Install local plugin**;
      prompts at load: **the thread permission, asked and granted**
- [x] Config tab: JSON editor as expected; saved only as a complete, valid JSON document (a fragment was silently
      not saved, see the pitfall in step 4); values kept after a restart: not yet tried
- [x] Network permission: prompt at the first request (and saved?) or added by hand: **added by hand in the
      Permissions tab**
- [ ] Which API calls worked in 2.5.4 (the log): reading the presets ______; `begin_update` from the poller thread
      ______ and from *Run* ______; notifications ______; the status window ______
- [ ] Events seen (log lines `preset selected`, `new project`, `project opened`): ______; any lifecycle event off
      the UI thread: ______
- [ ] Mapping per slot today (A1 PCTG `GFG97`, A3 TPU-AMS `GFU98`, A4 PETG `GFG03`, Ext PPA-CF `GFN97`): rule and
      preset each ______; slots left unmapped and why ______
- [ ] Colour: does a slot take the preset's default colour when the plug-in selects it? ______ (setting it is not
      possible in 2.5.4)
- [x] Bambu preset with a third-party print host: does the sync work on it, does the upload still work afterwards:
      **yes**, the preset "Bambu Lab P2S Bridge" with the printer agent "Bonzai Bridge" (OrcaSlicer's own sync, spike
      E2); the upload was unchanged
- [x] Stealth mode (on/off, from the log): **on**; any effect: none noticed; the plug-in works without Bambu's
      network plug-in
- [ ] More filaments in the project than spools: what stays not yet tried; fewer slots than spools: notification
      and log say how many to add not yet tried (OrcaSlicer's Overwrite / Map)
- [ ] A slot changed by hand stays until the AMS changes: not yet tried; an opened project keeps its list: not yet
      tried
- [ ] Unsaved-changes dialog during a sync (when and how often): ______
- [x] Time from an AMS change to the list in OrcaSlicer (the AMS line of the slots server vs. the `sync` line of
      the plug-in): measured by hand on 2026-12-17 through E2 – the owner pulled a spool and pressed OrcaSlicer's
      sync button within about 2 s; the list already showed the new state. With the poll of 5 s the delay is the
      poll interval at most
- [ ] Verdict: open for the script capability's own sync (not tried alone); the route through OrcaSlicer's own
      sync is E2, see below

### What the snapshot contract lacks

- **`filament_id` per tray and for the external spool** (Bambu's `tray_info_idx`). Without it only rule 3 is
  left, and `Generic <material>` misses everything the user tuned. The slots server sends it already.
- **`slicer_preset` per tray** (optional): the preset a person chose for the spool, from the bridge's spool data
  (NFC, phase 3). The printer never knows it; the slots server sends `null`.
- **A token kind for the plug-in.** `GET /api/printer` allows `admin` and `panel`; OrcaSlicer has the `slicer`
  token, which may only upload. Either `slicer` may read the printer, or a narrow read for the slicer. Until then
  the test uses the panel token or the slots server's own key.

Both fields are additions, so `schema_version` stays 1 (`src/shared/printer.ts`: adding a field is no breaking
change).

### Spike E2 – OrcaSlicer's own AMS sync through a printer agent

Spike E cannot add or remove filament slots or set their colours. OrcaSlicer's own *Synchronize filament list*
can, but only for a printer agent that reports an AMS. **E2** adds a second capability to the same plug-in
(`bonzai_filament_sync.py` 0.2.0): `BridgeAgent`, an `orca.printer_agent.PrinterAgentBase` with
`FilamentSyncMode.Subscription`, selectable as the **Printer Agent** of the bridge printer preset. Scope
(owner, 2026-12-17): click to sync is enough; no upstream change to OrcaSlicer.

How it works (OrcaSlicer 2.5.4, sources at `v2.5.4`, read for the API only):

1. Selecting the agent in the preset makes it the live agent (`GUI_App::switch_printer_agent`); OrcaSlicer hands
   it its callbacks (`NetworkAgent::set_printer_agent` → `set_on_local_connect_fn`, `set_on_local_message_fn`,
   `set_on_ssdp_msg_fn`, …) and shows the AMS sync button, because `get_filament_sync_mode()` is not *none*
   (`Sidebar::update_all_preset_comboboxes`).
2. `GUI_App::select_machine` turns the preset's **print host** into a LAN device with the id `host:port` and
   the preset's model id (`N7`), and connects it: `connect_printer()`. The agent answers *connected* once the
   bridge answered, OrcaSlicer asks for `pushall` and `get_version`, and the agent sends status messages in the
   printer's own JSON (`print.ams`, `print.vir_slot` id `255`, `info.module` with an `ota` version) to
   `on_local_message` – on every change of the snapshot, on request, and every 10 s as a keep-alive (OrcaSlicer
   counts a device as disconnected after 30 s of silence). They reach `MachineObject::parse_json` and the
   sidebar's AMS list (`Sidebar::load_ams_list`).
3. A click on the sync button runs `Sidebar::sync_ams_list` → `PresetBundle::sync_ams_list`: the slots become
   the AMS positions in order (A1…A4, then Ext; empty positions skipped), each with the tray's exact colour and
   the root preset carrying the tray's filament id, else `Generic <type>`.
4. The filament ids: OrcaSlicer 2.5.4's profiles carry minted `OF…` ids; its own Bambu agent swaps Bambu's
   `GF…` ids at its boundary (`resources/printers/bambu_filament_ids.json`, `docs/HLSD/filament_id.md`). A
   Python agent cannot override that hook, so the plug-in reads the same file from OrcaSlicer's install (found
   next to the bundled Python, inside the read-only folder plug-ins may read; config `bambu_filament_ids` to
   point elsewhere) and swaps on a hit. Spike E's rule 2 uses the same map – without it, rule 2 never matched
   in 2.5.4.
5. **Order of the two capabilities.** While the agent is connected, `FilamentSync` no longer syncs by itself.
   OrcaSlicer's sync ends with selecting slot 1's preset in the filament tab, which fires the lifecycle event
   `PresetSelected` (`filament`); the script then reads the slots and their colours (`filament_colour`) and runs
   `plan_upgrade`: only if the project's slots line up with the spools (same count, same colours), and only on a
   slot that still holds OrcaSlicer's own pick (a non-user preset with the spool's id, or `Generic <material>`),
   it selects the preset the bridge names (`slicer_preset`) or the user's own preset with the spool's filament
   id, through `begin_update()`. That changes the slot's preset, not its colour (the API's path never writes
   `filament_colour`). A slot changed by hand is left; running it again changes nothing. *Run* still does a
   full spike E sync.
6. Printing is untouched: the Print button branches on `use_bbl_network() || use_printer_agents`
   (`Plater::priv::on_action_print_plate`). With *Use 3rd-party print host* on and the preference *Use printer
   agents instead of print hosts* off (the default), it keeps calling `send_gcode_legacy`, the OctoPrint upload.
   The agent refuses every print call (`start_print` etc. answer "not supported") and accepts and ignores every
   other printer command (an error code would make OrcaSlicer show a dialog for its own background requests).

If the preset has no print host, the agent announces the bridge (device `host:port` of `bridge_url`, model
`model_id`) through the discovery callback every 15 s until something connects; it then has to be picked in the
Device tab. Not the planned path.

#### Steps (E2)

Slots server as in spike E steps 1–2; the plug-in config of spike E stays (`bridge_url`, `key`; the agent has no
config of its own and reads this one).

1. Install the plug-in again from `spikes/orca-plugin/bonzai_filament_sync.py` (*File → Plugins*, local
   install) so 0.2.0 replaces the copy in `%APPDATA%\OrcaSlicer\orca_plugins\bonzai_filament_sync\`; restart
   OrcaSlicer if the dialog still shows 0.1.0. The plug-in now lists two capabilities: **Bonzai filament sync**
   (script) and **Bonzai bridge printer agent** (printer connection). Both enabled. The config of spike E must be
   saved as a complete, valid JSON document in the Config tab of **Bonzai filament sync** (see the pitfall in
   spike E step 4); the agent has none of its own.
2. *Preferences*: **Use printer agents instead of print hosts** stays **off** (otherwise the Print button opens
   Bambu's send dialog instead of the upload). Note what *stealth mode* is set to.
3. Printer preset **Bambu Lab P2S Bridge** → *Printer settings › Basic information › Advanced*: *Use 3rd-party
   print host* stays on and the print host stays the bridge's address; **Printer Agent: Bonzai Bridge**. Save the
   preset. (Back to the old behaviour: set the dropdown back to its default and save.)
4. Watch the sidebar: the **AMS sync icon** appears in the filament list's header, next to its + and − buttons
   (the button OrcaSlicer shows for a Bambu printer on Bambu's network). Within about 5 s the python log shows
   `printer agent: device <host:port> connected` and a `status to` line.
5. *File → New project*, then click the sync icon. An empty project syncs at once (OrcaSlicer skips its dialog
   then); otherwise OrcaSlicer's dialog *Synchronize AMS filament information* opens: choose the overwrite first,
   the mapping in a second run. Expected today: 4 slots – A1 PCTG `#161616`, A3 TPU for AMS `#161616`, A4 PETG
   `#FFFFFF`, Ext PPA-CF `#161616`; a notice about an unknown filament for A4 is expected (`GFG03` has no
   OrcaSlicer preset in 2.5.4: Generic PETG).
6. A few seconds later, if a user preset carries a spool's filament id (one derived from e.g. *Generic PCTG @BBL
   P2S*), that slot switches to it and the notification *After the AMS sync: n slot(s) set to your own filament
   preset* appears; the colours stay.
7. Change a slot by hand (it must stay), change a spool in a copy of the fixture (the `status to` line follows
   within a poll; click sync again), open a project with more and one with fewer filaments, then sync.
8. Slice and press Print: the upload goes to the print host as before (slots server / bridge log: `POST
   /api/files/local`, `.gcode.3mf`, `plateindex`).

#### What to look at (E2)

- `python_<date>_<pid>.log` (`[bonzai-filament-sync]`): `printer agent 'bonzai-bridge' loaded`, `Bambu filament
  id map: <n> row(s) from …`, `printer agent: connect_printer for device …`, `… connected (bridge reachable)`,
  `printer agent: status to …: A1 PCTG/<id>/161616FF, …`, `ignoring the printer command …`, `upgrade after
  OrcaSlicer's AMS sync waits: …`, `sync (filament preset selected while the printer agent is live)` with one
  line per slot.
- `debug_<date>_<pid>.log.0`: `switch_printer_agent: printer agent switched to bonzai-bridge`,
  `select_machine: created or adopted machine dev_id=…`, `set_selected_machine: select new lan machine`,
  `local connect result: dev_id=…, state=0`, `publish_json: {"pushing"… code: 0`, `load_ams_list: <n> items`,
  `build_filament_ams_list: name A1 setting_id … color …`, `printer_model: source = … target = …`,
  `Printer agent plugin '…': <operation> failed: …` (a Python error inside an agent call),
  `is_info_ready: not ready …`.

#### To verify (E2, OrcaSlicer 2.5.4)

| Item | Relied on as | Source | Confidence |
| --- | --- | --- | --- |
| Registration | a capability subclassing `orca.printer_agent.PrinterAgentBase` is registered with `orca.register_capability`; at load OrcaSlicer calls `get_agent_info()` and lists `AgentInfo.id` in the preset's dropdown; ids must be unique | `NetworkAgentFactory::register_python_printer_agent`, `GUI_App` load callbacks, `PrinterAgentPluginCapability.cpp` | source, high |
| Dropdown for a Bambu preset | *Basic information › Advanced › Printer Agent* is shown for every printer preset when agents are registered; an empty value means the vendor default (Bambu), any other value is used as is | `TabPrinter` (Tab.cpp), `GUI_App::resolve_printer_agent_id` | source, high |
| Methods | must implement: `get_name`, `get_agent_info`, `connect_printer`, `disconnect_printer`, `send_message(_to_printer)`, `start_discovery`, `bind_detect`, `get/set_user_selected_machine`, the five `start_*` print calls, `set_server_callback`, the eight `set_on_*_fn`, `check_cert`, `ping_bind`, `bind`, `unbind`; optional: `get_filament_sync_mode`, `fetch_filament_info`, camera, `command_*`. A missing or raising method is logged and answered with -1 / empty | `PrinterAgentPluginCapabilityTrampoline.hpp` | source, high |
| Callbacks | `set_on_*_fn(fn)` receive Python callables (pybind11 `functional.h`); `None` removes one; calling them from the agent's own thread is safe because OrcaSlicer's callbacks only queue work on the UI thread (`CallAfter`) | trampoline, `GUI_App::init_networking_callbacks` | source; the call from a Python thread is untested |
| Device and connect | the print host becomes device `host:port` with the preset's model id; `connect_printer(params)` with `params.dev_id`; `on_local_connect(0, dev_id, "")` marks it online and triggers `pushall` and `get_version` | `GUI_App::select_machine`, `MachineObject::connect`, `set_on_local_connect_fn` handler | source, high |
| Status JSON | `{"print": {"command": "push_status", "msg": 0, "ams": {"ams": [{"id": "0", "tray": [{"id", "tray_type", "tray_info_idx", "tray_color" RRGGBBAA, "cols", "remain"}]}], "ams_exist_bits", "tray_exist_bits"}, "vir_slot": [{"id": "255", …}]}}`; `tray_info_idx` counts only together with `tray_type` | `MachineObject::parse_json`, `DevFilaSystemParser::ParseV1_0`, `MachineObject::parse_vt_tray` | source, high |
| Ready | `is_info_ready()` needs one full push (`msg` 0) and a non-empty module list (`get_version` answer); `check_printer_initialized` passes without extruder data | `MachineObject::is_info_ready`, `Plater::check_printer_initialized` | source, high |
| Same printer | the device's model id (from the preset, `N7`) equals the preset's; a system preset with model `N7` and a matching nozzle exists | `Plater::is_same_printer_for_connected_and_selected`, `get_printer_preset` | source, medium (depends on the preset's model id) |
| Sync | the button runs `Sidebar::sync_ams_list` → `PresetBundle::sync_ams_list`: slot count and colours from the AMS list; filament id matched against compatible root presets, else `Generic <type>` (with a notice); empty project → no dialog, overwrite | `Plater.cpp`, `PresetBundle.cpp`, `SyncAmsInfoDialog::is_need_show` | source, high |
| Filament ids | profiles carry `OF…` ids; Bambu's `GF…` ids map through `resources/printers/bambu_filament_ids.json` (100 rows in the installed 2.5.4); plug-ins may read the resources folder | `docs/HLSD/filament_id.md`, `PluginAuditManager` (resources as read-only root), installed file | source and install, high |
| Order | OrcaSlicer's sync ends with `select_preset` in the filament tab → `PresetSelected` (`filament`) for plug-ins | `Sidebar::sync_ams_list`, `Tab::select_preset` | source, medium |
| Colours kept | `begin_update(slot, name)` sets the slot's preset (`set_filament_preset`) and never writes `filament_colour` | `PluginHostPresets.cpp`, `Plater::on_filament_change` | source, medium (the filament tab's own reload not traced) |
| Live test 2026-12-17 | confirmed: the agent in the dropdown, `switch_printer_agent: printer agent switched to bonzai-bridge`, `select_machine: created or adopted machine dev_id=<print host>:<port>`, the connect, the map of 100 rows loaded, status every 5 s, the sync button next to + and −, one click setting four slots with the right colours, the upload unchanged. Not confirmed: the upgrade to user presets and keeping the colours during it (no user preset with those ids, the slots server sends no `slicer_preset`) | live | confirmed, upgrade open |
| Upload | Print still calls `send_gcode_legacy` while `use_bbl_network()` is false and `use_printer_agents` is off | `Plater::priv::on_action_print_plate`, `PresetBundle::use_bbl_network`, `AppConfig` default | source, high |

#### Findings to note (E2)

Run on 2026-12-17: the slots server on the home server, live from the printer over MQTT; OrcaSlicer 2.5.4 in
stealth mode on the owner's PC, no Bambu network plug-in in use; plug-in 0.2.0, both capabilities enabled. The
preference "Use printer agents instead of print hosts" stayed off.

- [x] (1) The agent in the dropdown of the Bambu P2S Bridge preset, label **Bonzai Bridge**; selected and saved:
      yes (Bambu preset, third-party print host on); log `printer agent switched to bonzai-bridge`: yes, and
      `select_machine: created or adopted machine dev_id=<print host>:<port>`; stealth mode on/off: **on**
- [x] (2) The AMS sync icon next to + and −: **yes**, in the filament header; seconds until `connected` / first
      `status to` line: not measured. The agent connected, loaded `bambu_filament_ids.json` (100 rows) and pushed
      the status every 5 s
- [x] (3) Click: on a new project **directly**; slots afterwards: **four filament slots with the right colours** –
      1 Generic PCTG black (AMS A1), 2 Generic PCTG black (A2), 3 Bambu PETG Matte white (A4), 4 PETG Matte white
      (external spool); Ext included: yes; the empty slot A3 is skipped, so the project's numbers do not match the
      AMS slots, and identical spools appear twice; unknown-filament notice: not noted; mapping mode tried: not
      yet (Overwrite / Map with a non-empty project)
- [ ] (4) Upgrade by the script: the capability's upgrade step ran after the native sync and logged "nothing to
      upgrade" – correct, because the owner has no own presets with those filament ids and the slots server sends
      no `slicer_preset` yet. The upgrade to user presets and keeping the colours during it are **not yet
      tested**; slot changed by hand stays: not yet tried; repeated syncs: not yet tried
- [x] (5) Print to the bridge (OctoPrint upload, `.gcode.3mf`, plate) still works: **yes**, unchanged. Sliced and
      uploaded with "Upload"; the endpoint received `POST /api/files/local` with `print=false`, `path=""`,
      `plateindex=1` and a `.gcode.3mf`, answer 201. `slice_info` named only the filament actually used (id 3,
      PETG, #FFFFFF, 0.35 g); `project_settings` carried all four synced filaments and colours; any Bambu send
      dialog instead: none
- [x] Python errors (`Printer agent plugin '…' failed`), hangs or crashes: none reported. One pitfall: the config
      as a fragment was not saved (see spike E step 4)
- [x] Device tab with the agent: not looked at on its own; with the print host's "Device UI" field
      (`print_host_webui`; in the print host dialog under "Hostname, IP or URL", opened by the Wi-Fi icon in the
      Printer header of the Prepare tab) set to a URL of the slots server, the Device tab became a web view of that
      URL. The top-level page load carried **no** API key (the slots server answered `token_required`):
      OrcaSlicer adds the preset's API key only to requests the page itself makes, as the header `X-API-Key`. The
      printer agent stayed connected and the native AMS sync **still worked** with "Device UI" set. The field was
      emptied afterwards
- [x] File name: `basic_cube_-_1mm_PCTG_17m2s.gcode.3mf` although the object used filament 3 (PETG): OrcaSlicer's
      default filename format `{input_filename_base}_{filament_type[0]}_{print_time}.gcode` takes the **first**
      filament of the list. Cosmetic; the bridge never reads the file name (it reads `slice_info`)
- [x] Owner's decision on the duplicates and shifted numbers (2026-12-17): keep it – one entry per spool,
      duplicates and shifted numbers accepted. The bridge's pre-flight (AP-23) maps the file's filaments to slots
      by material and colour at the start, so the number chosen in OrcaSlicer does not matter; duplicates are
      OrcaSlicer's normal behaviour, and merging them would mean showing OrcaSlicer an AMS that does not exist
      (OrcaSlicer's "Map" sync mode would then be wrong); with two identical spools the bridge can pick the fuller one
- [ ] Not yet tried: a slot changed by hand (should stay); projects with more and with fewer filaments than
      spools (Overwrite / Map). A spool change reached OrcaSlicer's sync within about 2 s (see spike E's findings)
- [x] Verdict E2: **keep the agent.** OrcaSlicer's own sync sets slot count and colours, which a script plug-in
      cannot in 2.5.4; the script part only upgrades presets, and that part is still to be tested

### The fallback route (not built)

If the Python agent hits a wall at runtime: OrcaSlicer's built-in Moonraker agent (`printer_agent` =
`moonraker`) reads filaments with count and colours from `GET /server/database/item?namespace=lane_data` (with
`X-Api-Key`; its fields in `docs/HLSD/filament_id.md`). The bridge would have to offer that Moonraker endpoint,
the ids would have to be OrcaSlicer's (`OF…`), and the external spool would become lane B1 instead of *Ext*.
Only if E2 fails, and with the wall described first.

---

## Spike F – smart plug (AP-44)

Runs on the server with the **Voltcraft SEM6000** in its socket and the printer plugged into it. It answers the
first step of AP-44 (development plan, phase 4): does the server's own Bluetooth reach the plug, does the sign-in
with the PIN work, what does one reading give – and so decision B9, how the bridge's later `PowerService` talks to
the plug.

**How it is built** (the candidate for B9): Node, in the spike's own process, over BlueZ's D-Bus interface with
[`@homebridge/dbus-native`](https://github.com/homebridge/dbus-native) 0.7.9 (MIT, pure JavaScript, no native
build, maintained; its dependencies are MIT, Apache-2.0 and BlueOak-1.0.0). Nothing new comes onto the server but
that npm package: no Python, no apt package besides `bluez`. The plug's protocol is our own code
(`plug/protocol.ts`), written from the protocol descriptions of
[voltcraft-sem-6000](https://github.com/Heckie75/voltcraft-sem-6000/blob/master/API.md) (MIT) and
[sem6000](https://github.com/trimm-b/sem6000/blob/master/PROTOCOL.md) (MIT); no code was taken. The alternatives,
compared on 2026-12-18:

| | Needs on the server | For the bridge later |
| --- | --- | --- |
| **Node + `@homebridge/dbus-native` (chosen)** | one npm package (pure JavaScript) | the same code moves into the bridge's process, as `nfc-pcsc` did for B8; the bridge's unit already allows Unix sockets |
| Python + `python3-bleak` from Debian | an apt package, a second language | a helper service with its own IPC, or the client rewritten in TypeScript |
| Python + `python3-dbus` + `python3-gi` | two apt packages, GLib main loop | as above, and lower level than bleak |

`dbus-next` (MIT) has the nicer API but no release since 2022 and pulls `xml2js` 0.4 (an advisory); `node-ble` builds
on it. `sem6000-mqtt` is GPL-3.0: not read.

Files: `plug/sem6000.ts` (the command), `plug/spike.ts` (the flow: scan, connect, sign in, read, switch),
`plug/bluez.ts` (BlueZ's object tree, scan, connect, the line to the plug), `plug/dbus-link.ts` (the system bus),
`plug/protocol.ts` (frames, pure). Everything but the radio is tested on the development machine: the protocol
against the byte captures of both documents, the flow against a fake BlueZ with a simulated plug
(`test/plug/` of the bridge, run by `npm run check`), dbus-native's marshalling in `plug/dbus-link.test.ts`, and
`dbus-link.ts` once against a real `dbus-daemon` with a stand-in for bluetoothd (2026-12-18, in WSL: the object tree,
a property, an error reply, a notification and a write came through as expected).

### Before the first run

1. The Ansible role `bluetooth` (`deploy/ansible/README.md`) with your login in its group:

   ```
   cd ~/bruno-bridge/deploy/ansible
   ansible-playbook site.yml --tags bluetooth -e '{"bluetooth_access_users": ["<your login>"]}'
   ```

   The last task prints `Bluetooth controller hci0: on, not discoverable, not pairable.` Log out and in again;
   `id` then lists the group `bluetooth`.
2. The spikes' packages (once, and after this branch brought `@homebridge/dbus-native`): `cd ~/bruno-bridge/spikes`
   and `npm install`.
3. **Close the plug's own app** on every phone, or switch the phone's Bluetooth off: the plug takes one connection
   at a time and stops advertising while a phone holds it.
4. The PIN: the one set in the plug's app (factory setting `0000`). The script asks for it without showing it.
   Never write it into a file in the repository, an issue or a chat; `PLUG_PIN` in `spikes/.env` (git-ignored) or the
   environment is possible, the prompt is safest.

### Steps

All from `~/bruno-bridge/spikes`, as your login (not root):

```
node plug/sem6000.ts --help
node plug/sem6000.ts --scan-only                  # 1. is the plug heard at all? (no PIN asked)
node plug/sem6000.ts                              # 2. connect, sign in, read once
node plug/sem6000.ts                              # 3. the same twice more: how stable is it?
node plug/sem6000.ts --switch on                  # 4. only if it was off; asks you to type ON
node plug/sem6000.ts --switch off --printer-idle-and-cold   # 5. only with the printer idle and cold; type OFF
```

Step 5 cuts the printer's power. Only when the printer's screen shows no print running or paused and the nozzle
below 50 °C – and with the switch on the printer's back still on, so step 4 brings it back. Without
`--printer-idle-and-cold` the script refuses before it touches the radio; without typing exactly `OFF` it switches
nothing. With several plugs in range, the script lists them and asks which; `PLUG_ADDRESS` names one directly.

### What you should see

The numbers are examples; the address is never printed in full (`…:EE:FF` is enough to tell devices apart):

```
Controller hci0: on
Scanning up to 10 s for Bluetooth LE devices ...
Scan done after 10.0 s: heard 14 device(s), 1 candidate(s) (the others are not listed).
  [1] Voltcraft  address …:EE:FF  RSSI -48 dBm  service fff0: yes
Using [1].
Connecting ...
Connected in 1.4 s (attempt 1), services read in 0.8 s. Writes to fff3: without response (flags write-without-response), MTU 23
Device info (fff1): vendor VOLCFT, firmware 1.15, hardware 2.0  [56 4f 4c 43 46 54 04 00 03 00 00 01 0f 02 00 19]
Signed in with the PIN (attempt 1, 0.2 s).
Measurement:
  State:            on
  Power:            11.204 W
  Voltage:          231 V
  Current:          0.093 A
  Frequency:        50 Hz
  Lifetime counter: 0 Wh (hardware below 3 always reports 0)
  Raw answer: 0f 11 04 00 01 00 2b c4 e7 00 5d 32 00 00 00 00 00 00 …
History, last 24 hours (Wh, oldest first): 0 0 … 12  sum 210 Wh
History, last 30 days (Wh, oldest first): …  sum … Wh
History, last 12 months (Wh, oldest first): …  sum … Wh
Disconnected.
```

The history needs the plug's clock: after a power cut it reads only zeros until the plug's app (or a later
`set time` command) sets it again (PROTOCOL.md). The power reading lags about one sampling window behind a switch,
so the script reads again 2 s after switching.

### What can go wrong

| What you see | Why, and what to do |
| --- | --- |
| `The plug was not found` | Not in range, not in a socket, or its app holds the connection: close the app, `--seconds 30`. `--scan-only` shows how many devices were heard at all (0 means the controller hears nothing: `journalctl -u bluetooth -b`) |
| `AccessDenied … this login may not talk to BlueZ` | Your login is not in the group `bluetooth`: the role with `bluetooth_access_users`, then log in again |
| `Bluetooth controller hci0 is off` / `no Bluetooth controller` | Run the role `bluetooth`; `rfkill` state and firmware: `deploy/ansible/README.md` |
| `org.bluez.Error.Failed … le-connection-abort-by-local` or `Page Timeout` | The connection did not come up three times: the app connected, the plug out of range, or the metal case of the server in the way; run again, note how often |
| `no answer to the sign-in after 3 tries` | Most often the plug's app is connected at the same time; otherwise the device is not a SEM6000 |
| `the plug rejected the PIN` | Wrong PIN: the one from the plug's app; a reset of the plug sets it back to `0000` |
| `BlueZ forgot the device` | More than about 30 s between the scan and the connect: run again |
| The plug stays connected after the script was killed | `bluetoothctl disconnect <address>` (prints the address: do not paste it), or wait until the plug drops the link |

### Findings to note

Write them here, without the plug's address, the PIN or a serial number; the raw answers above may be pasted (they
carry none of these).

- [ ] Role `bluetooth` applied: the line of its last task, and whether `--check` before showed only the expected
      changes
- [ ] `--scan-only`: plug heard? Its name, RSSI, `service fff0: yes`? How many seconds until it appeared?
- [ ] Connect: attempts and times of three runs; MTU; write type and flags of fff3
- [ ] Device info: vendor, firmware, hardware (hardware 3 or later means the lifetime counter is real)
- [ ] Sign-in: which attempt worked (the plug is said to ignore the first command often); a wrong PIN once on
      purpose: does it answer "rejected" or stay silent?
- [ ] Measurement with the printer idle: W, V, A, Hz; the raw answer once. Does the lifetime counter match the total
      in the plug's app? (Bytes 12–15 per API.md; sem6000's code reads bytes 10–13: the raw answer settles it)
- [ ] History: zeros (clock not set) or values? Does the current hour grow between two runs?
- [ ] Switching (if done): the answer, the time until the printer was dark / started, the power 2 s later
- [ ] Anything that disagrees with scope section 4 item 9 or this README
- [ ] **B9:** keep the Node client over D-Bus for the `PowerService`, or a reason against it

---

## Tests without hardware

```
npm test                                  # node:test: scrubber, payloads, NDEF, reader choice, slots server, smoke tests, D-Bus values of the plug
cd nfc/py && python3 -m unittest -v       # Python NDEF and reader choice
cd orca-plugin && python3 -m unittest -v  # the OrcaSlicer plug-in (Python 3.12+; on Windows py -3)
```

The plug's protocol, BlueZ client and flow are tested from the bridge's root with `npm run check` (`test/plug/`).

The smoke test runs `record.ts`, `send.ts` and `upload.ts` as child processes against a fake broker (aedes) and
a fake implicit-FTPS server on 127.0.0.1 that refuses data connections without TLS session reuse; it needs the
`openssl` CLI for a throw-away certificate and is skipped without it.
