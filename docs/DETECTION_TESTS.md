# Detection tests at the printer

Does the P2S's own failure detection work for prints the bridge starts in LAN-only mode with developer mode? This
file is for the owner's session at the printer (to-do `spaghetti-and-print-error-detection`). It says what the
recordings already prove, how to provoke each detection safely, what the recording must show, and what each result
decides. Findings go to `docs/HARDWARE.md` of the main repository afterwards.

## What is known before the session (from the 25 recordings, firmware 01.03.00.00)

**Proven:**

- In every one of the 5512 status reports, in LAN-only mode, the printer reports its camera checks switched on:
  `xcam.spaghetti_detector`, `printing_monitor`, `print_halt` (pause when it detects something), `first_layer_inspector`
  and `buildplate_marker_detector` are `true`, `halt_print_sensitivity` is `"medium"`, `allow_skip_parts` is `false`.
  No value changed when a print was started over MQTT.
- Every recorded print was started over LAN MQTT with `project_file`, the command the bridge sends (from spike B's
  `send.ts`); none was started from the screen, so there is no comparison with a screen start yet.
- The start command switches no camera check off. The bridge's `project_file` sends `layer_inspect: true` and
  `timelapse: false`, and nothing else about the camera checks. The printer's answer has `cfg: "0"`, which is not one
  of the camera checks. The camera checks are settings on the printer's screen (`xcam_control_set` in OpenBambuAPI),
  and the bridge never sends that command.
- The camera's AI runs for prints started over MQTT in LAN-only mode. The build plate marker detection
  (`buildplate_marker_detector`, another check of the same camera) paused MQTT-started prints with `print_error`
  0500-8051 (wrong plate) and 0500-8062 (marker not read) in the plate-detection spike.
- No spaghetti, detached print or other camera alarm happened in any recording, so none of their codes was ever seen.

**Likely:** the spaghetti detection works as well. It is a setting of the same camera on the printer, it reports
itself as on, and it needs no cloud: forum reports and other printers' documentation say it keeps working in
LAN-only mode. Bambu's own LAN-mode page could not be read for this, and nothing official confirms it for the P2S.

**Unknown:** whether it detects anything on the P2S in LAN-only mode, how fast it is, and which of the codes below the
P2S sends. Also unknown: what the changing `cfg` and `fun` bit fields mean. Neither changed with a camera setting
in the recordings; both change at a print's start and end.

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

1. Idle printer, recorder running. On the screen switch *Spaghetti detection* off, wait 10 s, switch it on again;
   the same for *Pause printing when a defect is detected*, if the screen has it.
2. **The recording must show** `xcam.spaghetti_detector` (and `print_halt`) going `false` and back to `true`, and
   whether `xcam.cfg`, `print.cfg` or `fun` change with it.
3. **Decides:** if the fields follow the screen, the bridge can read the setting and show it (and warn when it is off).
   If nothing changes, the report's `true` values prove nothing about the setting, and test 2 decides alone.

## Test 2 – spaghetti, a print started by the bridge (about 15 minutes)

1. Recorder running. Release the box in the app or at the panel and let the bridge start it. Let it print about
   5 mm (a few minutes after the first layer).
2. **Pause** it from the panel. When the toolhead has moved away and the state is paused, open the door and lift the
   part off the plate by hand (leave the purge line). Close the door and **resume** from the panel. The printer now
   prints into the air above an empty plate: spaghetti forms.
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
bridge. With the queue, the plate is confirmed clear in the panel first, as always.

- **Detected here, not in test 2:** something in the bridge's start switches it off; compare the two recordings' start
  commands and reports. A fix in the bridge's `project_file`.
- **Not detected here either:** the P2S does not detect spaghetti in LAN-only mode (or not this kind). Then the
  self-hosted alternative in the findings applies.

## Not tested, on purpose

- **Foreign objects on the bed:** the nozzle probes the whole bed at the levelling, so an object the printer misses
  could be hit. Not provoked.
- **Air printing, nozzle clumping, waste chute pile-up:** cannot be provoked without risking the hotend or the
  extruder. Their codes are in the table above. When one happens in normal use, the bridge logs and shows it, and
  that report is the evidence.
- **First layer inspection:** the P2S has no lidar. Its codes are listed; it is not provoked.

## After the session

Hand the scrubbed recordings and the photos to the agent. The findings go to `docs/HARDWARE.md` of the main
repository (section "Printer"), and the to-do `spaghetti-and-print-error-detection` is closed with what the bridge
does next.
