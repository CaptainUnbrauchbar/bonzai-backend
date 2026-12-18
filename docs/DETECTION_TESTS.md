# Detection tests at the printer

Does the P2S's own failure detection work for prints the bridge starts in LAN-only mode with developer mode? This
file is for the owner's session at the printer (to-do `spaghetti-and-print-error-detection`). It says what the
recordings already prove, how to provoke each detection safely, what the recording must show, and what each result
decides. Findings go to `docs/HARDWARE.md` of the main repository afterwards.

## What is known before the session (from the 25 recordings, firmware 01.03.00.00)

**Proven:**

- In all 5512 reports with the camera fields (LAN-only mode; overlapping recordings count some twice), the printer
  reports its camera checks switched on: `xcam.spaghetti_detector`, `printing_monitor`, `print_halt` (pause when it
  detects something), `first_layer_inspector` and `buildplate_marker_detector` are `true`, `halt_print_sensitivity`
  is `"medium"`, `allow_skip_parts` is `false`. No value changed when a print was started over MQTT.
- Every recorded print was started over LAN MQTT with `project_file`, the command the bridge sends (from spike B's
  `send.ts`); none was started from the screen, so there is no comparison with a screen start yet.
- The start command switches no camera check off. The bridge's `project_file` sends `layer_inspect: true` and
  `timelapse: false`, and nothing else about the camera checks. The printer's answer echoes the command with `cfg: "0"`
  (meaning unknown). The camera checks are switched by `xcam_control_set` (OpenBambuAPI: `module_name`
  `spaghetti_detector`, `printing_monitor`, `first_layer_inspector`, `buildplate_marker_detector`, `pileup_detector`,
  `airprint_detector` or `clump_detector`, with `control` and `print_halt`) or on the screen, and the bridge never
  sends that command.
- The printer's camera vision works in LAN-only mode and answers MQTT: the plate-detection spike read the plate
  marker with the P2S's own `M972` macro sent as `gcode_line`, and the marker check paused prints with `print_error`
  0500-8051 (wrong plate) and 0500-8062 (marker not read), skipped with the MQTT command `ignore`
  (`spikes/README.md`, step 10).
- No spaghetti, detached print or other camera alarm happened in any recording, so none of their codes was ever seen.

**Likely:** the spaghetti detection works as well, for prints the bridge starts. It is a setting of the same camera,
it reports itself as on, and it runs on the printer: the P2S has a 2 TOPS neural processor (its published
specifications), and forum reports for other Bambu printers say the detection keeps working in LAN-only mode.
Bambu's own LAN-mode page refuses automated reads, and nothing official confirms it for the P2S. That the plate
warnings came during prints started over MQTT is likely too (the spike used its MQTT scripts) but not written down.

**Unknown:** whether it detects anything on the P2S in LAN-only mode, how fast it is, and which of the codes below the
P2S sends. Also unknown: what the bit fields mean. `xcam.cfg` (8089015, the same in every report) is probably the
switches of all modules, including the three the report does not name (pile-up, air printing, clumping); `cfg` and
`fun` change at a print's start and end, never with a camera setting in the recordings.

**The codes to watch for** (from the HMS catalogue, `src/services/hms/`; which ones the P2S uses is part of the test):

| Code | Where | Meaning (shortened) |
| --- | --- | --- |
| 0C00-0300-0003-0008, 0C00-0300-0003-001B | `hms` | possible spaghetti: check and decide (a warning) |
| 0300-8003, 0C00-8042, 0C00-C004 | `print_error` | spaghetti detected by the AI print monitoring (with `print_halt`: paused) |
| 0500-8099 | `print_error` | AI detected a possible print shift or collapse (a part come loose) |
| 0C00-803F, 0C00-8043 | `print_error` | AI detected nozzle clumping |
| 0C00-8040, 0300-802F, 0300-0900-0002-0007 | `print_error` / `hms` | air printing detected |
| 0C00-0300-0003-0006, 0C00-8005, 0C00-C006 | `hms` / `print_error` | purged filament piling up in the waste chute |
| 0C00-0100-0002-0008, 0C00-0400-0002-0026 | `hms` | no image from the live view camera: spaghetti detection not available |

The bridge already passes `hms` and `print_error` with their text on to the app and the panel. The panel shows a
pause with an unknown code as "printer paused" with *Resume* and *Stop*; only the two plate codes offer *Ignore*.

## Before the session

- The bridge runs as usual (the queue starts the test prints). LAN Only Liveview is on (the camera must work), and
  go2rtc's stream shows the bed. Note the screen's settings under the AI monitoring menu (each switch and the
  sensitivity) and take a photo of them.
- Start the recorder on the server, from the bridge checkout's `spikes/` folder, before each test and stop it with
  Ctrl+C after it:
  `node printer/record.ts --label detect-<test> --with-requests`. It writes `printer/raw/*.ndjson`; scrub it with
  `printer/scrub.ts` before it goes anywhere near a repository.
- Use a PLA spool from the AMS, a Textured PEI plate, and a small part: a hollow 20 × 20 × 40 mm box with
  two walls, no brim, sliced for that plate. Stay next to the printer for the whole test, with the panel's *Stop* at
  hand.

## Test 1 – the report mirrors the screen (two minutes, harmless)

1. Idle printer, recorder running. On the screen switch *Spaghetti detection* off, wait 10 s, switch it on again.
   Then the same, one at a time with 10 s between, for every other switch of the AI monitoring menu (pause on a
   defect, nozzle clumping, air printing, waste chute pile-up, whatever the screen shows) and the sensitivity. Write
   down the order and the time of each switch.
2. **The recording must show** `xcam.spaghetti_detector` (and `print_halt`) going `false` and back to `true`, and
   which bits of `xcam.cfg`, `print.cfg` or `fun` change with each switch.
3. **Decides:** if the fields follow the screen, the bridge can read every setting (the unnamed ones from
   `xcam.cfg`), show it and warn when one is off. If nothing changes, the report's `true` values prove nothing about
   the setting, and test 2 decides alone.

## Test 2 – spaghetti, a print started by the bridge (about 15 minutes)

1. Recorder running. Release the box in the app or at the panel and let the bridge start it. Let it print about
   5 mm (a few minutes after the first layer).
2. **Pause** it from the panel. When the toolhead has moved away and the state is paused, open the door and lift the
   part off the plate by hand (leave the purge line); the open door shows as `hms` 0300-9600-0003-0001, which is
   expected. Close the door and **resume** from the panel. The printer now prints into the air above an empty
   plate: spaghetti forms.
3. Watch the camera image and the screen. **Stop the print by hand** (panel *Stop*, or the screen) as soon as either
   happens:
   - 3 minutes have passed since the resume without a detection, or
   - filament starts to curl up onto the nozzle or the toolhead – **never let it build a blob around the nozzle**.
4. Note the time of the resume, when the spaghetti could be seen, and when the printer reacted (warning on the screen,
   pause), with the screen's text and code. Take a photo of the screen's message.
5. **The recording must show** from the resume on: `hms` and `print_error` (which code, how long after the resume),
   `gcode_state` (`PAUSE`?), `stg_cur`, `mc_print_stage`, and the `xcam` fields unchanged. If the printer paused: send
   *Stop* from the panel (not *Resume*) and note that the bridge confirmed it.
6. **Decides:**
   - **Detected and paused:** the built-in detection works through the bridge in LAN-only mode. Nothing to install;
     the bridge reacts to the codes the recording shows (a push notification to the owner with the camera picture
     and the text, *Stop* or *Resume* from the app – a follow-up to-do).
   - **Only a warning in `hms`, no pause:** the detection works, `print_halt` does not pause this way. The bridge pauses
     itself on that code (its own `pause`), after the owner agrees.
   - **Nothing within 3 minutes:** run test 3 before deciding.

## Test 3 – only if test 2 detected nothing: a print started at the screen (about 15 minutes)

Repeat test 2 with the same file, started from the printer's screen (its file list on the USB stick), not by the
bridge. Have no job waiting in the queue, so that the bridge starts nothing after it; the plate is clear before the
start, as always.

- **Detected here, not in test 2:** something in the bridge's start switches it off; compare the two recordings' start
  commands and reports. A fix in the bridge's `project_file`.
- **Not detected here either:** the P2S does not detect spaghetti in LAN-only mode (or not this kind). Then the
  self-hosted alternative below applies.

## Test 4 – a pause and a stop at the screen (two minutes, harmless)

For the notices (`src/services/channel/notices.ts`). A pause or stop through the bridge, the app or the slicer is a
person's because the printer confirms the command over MQTT; one made at the printer's own screen confirms nothing.
Today such a pause goes to the admins' phones 20 s later as `print_paused` with cause `unknown`, and a stop at the
screen is told apart from a failure only by `0300-400C`, which replaced the code of before 6 and 16 s after `FAILED`
in the recordings.

During any print, with the recording running: pause at the screen, wait 30 s, resume; then stop at the screen.

- **The report names the screen's pause in some field** (a `print_error`, an HMS entry, a stage of `stg_cur`, a
  field that only a screen pause sets): the notices can tell it as a person's and send nothing – a follow-up to-do.
- **Nothing tells it:** it stays a `print_paused` of unknown cause, and the owner switches that kind off in the app if
  it bothers him.
- **The stop:** note how long after `FAILED` the code `0300-400C` comes. More than 30 s would make a stop at the screen
  a `print_failed`; then the bridge's wait (`FAIL_CODE_WAIT_MS`) goes up.

## Not tested, on purpose

- **Foreign objects on the bed:** the levelling touches the bed with the nozzle, so an object the check misses could
  be hit. Not provoked.
- **Air printing, nozzle clumping, waste chute pile-up:** cannot be provoked without risking the hotend or the
  extruder. Their codes are in the table above. When one happens in normal use, the bridge logs and shows it, and
  that report is the evidence.
- **First layer inspection:** the P2S's published specifications name no Micro Lidar, so what `first_layer_inspector`
  does on it is unknown. Its codes are listed; it is not provoked.

## If the built-in detection does not work

The recommendation (research of 2026-12-18; every number is an estimate from published figures, not measured here):
**Obico's detection service `ml_api` alone, as a separate container on the server**, asked by the bridge. It is
never code in this repository.

- **What is installed:** Docker Engine or Podman from Debian (Apache-2.0), and the `ml_api` image built unmodified
  from a pinned tag of `TheSpaghettiDetective/obico-server` (AGPL-3.0). The image downloads Obico's model weights,
  whose licence is not stated; treat them as AGPL as well. It listens on the loopback only (port 3333), with a
  token in `ML_API_TOKEN`. Obico's full server (web app, database, OctoPrint agent) is not needed. Also `ffmpeg`,
  because go2rtc needs it for a still picture of the H.264 stream.
- **What the bridge calls:** while a print runs, every 10 s,
  `GET /p/?img=<go2rtc's /api/frame.jpeg address>` with `Authorization: Bearer <token>`. The answer is the boxes
  the model found, each with a confidence (its threshold for a box is 0.08).
- **Load on the N150:** the model is YOLOv2 at 416 × 416, about 35 billion operations a picture. On the four cores
  that is about 0.5–1.5 s a picture. One picture every 10 s comes to 5–15 % of the processor while printing, about
  0.3–0.8 W more, about 1 GB of memory and no heat problem for the fanless box. Through the integrated graphics
  (OpenVINO, Obico's `docker-compose.intel.yml`) a picture should take about 0.1–0.2 s.
- **Stopping:** the bridge decides, with its own smoothing (several pictures in a row above a level, written by us,
  not copied). First a warning with the picture to the owner, then the bridge's own `pause`, never `stop`;
  *Resume* or *Stop* from the app or the panel.
- **False alarms:** Obico names bad light and unusual shapes. The bridge would keep the chamber light on while
  printing and not judge the first minutes (purge line, skirt); the levels are tuned with the owner over a few prints.
- **Work:** about 2–3 days: an Ansible role, a detection service in the bridge (config, the loop, the smoothing, tests
  on stored pictures, the push), then one tuning session.

Not chosen:

- **PrintGuard** is lighter: a ShuffleNetV2 model, 5–30 ms a picture on one thread of an Apple M1 Max (published),
  and it runs on a Raspberry Pi 4. But its code is GPL-2.0 and its weights are AGPL-3.0 or commercial. It is young
  (2025), its accuracy on real failures is not published beyond the dissertation it comes from, and it wants to
  command the printer itself, which must stay the bridge's job.
- **A permissively licensed model inside the bridge:** none was found; training one is a project of its own.

## After the session

Hand the scrubbed recordings and the photos to the agent. The findings go to `docs/HARDWARE.md` of the main
repository (section "Printer"), and the to-do `spaghetti-and-print-error-detection` is closed with what the bridge
does next.
