# Tests at the printer

What the bridge built without the hardware and what only the printer can confirm: the steps for the owner's
sessions at the printer, one section per work package. The phase-0 spikes have their own steps in
`spikes/README.md` (spike B); a finding that contradicts the scope goes back into scope section 4 of the main
repository, and a confirmed or corrected protocol fact into the header of the code that relies on it.

## For every session

- **The recorder** runs on the server from `spikes/` for the whole session, one label per step:
  `node printer/record.ts --label ap42-<step>`. Raw recordings stay on the server; the ones that should become
  fixtures go through `printer/scrub.ts` first (spike B, step 13).
- **The bridge** runs on the server as usual. The calls below go to it over loopback with the admin token in a
  shell variable `ADMIN` (from the bridge's env file; never into a file, a chat or the history):

  ```
  call() { curl -s -X POST "http://127.0.0.1:8787$1" -H "Authorization: Bearer $ADMIN" \
    -H 'Content-Type: application/json' ${2:+-d "$2"}; echo; }
  call /api/printer/fan '{"fan":"part","percent":50}'
  ```

  `GET /api/printer` (same header, no body) shows state, temperatures and the slots' `in_use` meanwhile.
- **Note the time** (UTC, from the recorder's status line) of every call and of everything you see at the printer,
  and keep the bridge's answer (JSON).
- **Stop** when the printer does something you did not expect: `POST /api/printer/stop` does not cover these
  commands; use the printer's screen.

## AP-42: extended control (built 2026-12-18, nothing tried yet)

The bridge's side: `src/services/printer/commands.ts` (payloads and their sources), `control-rules.ts` (when a
command is allowed), `extended-control.ts` (what confirms it), routes in `src/routes/printer-control.ts`
(`docs/ARCHITECTURE.md`, "Extended control"). The steps go from harmless to the ones that heat or feed; each says
why it needs what it needs. The bridge has no axis moves and no homing: step 6 records them from the printer's own
screen so that they can be built later.

**Before you start:** the printer idle (`IDLE`, `FINISH` or `FAILED`), **the build plate empty**, two spools in the
AMS whose material is set, and for step 7 one AMS slot loaded (from the screen, or step 7 loads one first).

**The stop for everything:** `POST /api/printer/stop` does not cover these commands. Use the printer's screen; for a
G-code line that does something unexpected, **the printer's power switch** is the stop – the bridge cannot take back
a line it sent (the line takes only commands of an allowlist that neither move nor heat, docs/ARCHITECTURE.md).

**Heat and a restart:** a target the bridge set is set back to 0 by the bridge after 30 minutes (`off_at` in the
answer). The limit survives a restart (`heat-holds.json` in the data folder), and a graceful stop switches the held
heaters off first. A target set at the screen is never the bridge's: switch it off yourself (step 4's off call, or
the screen).

### 1. Look only: what the idle printer reports

- **Send:** nothing; the recorder's `pushall` is enough.
- **At the printer:** note which air duct mode the screen shows and what its fan page shows.
- **The recording must show:** `cooling_fan_speed`, `big_fan1_speed`, `big_fan2_speed`, `heatbreak_fan_speed`,
  `fan_gear`, `aux_part_fan`, `device.airduct` (`modeCur`, `modeList`, `parts`), `home_flag`,
  `device.toolhead.pos_x/y/z`, `print_real_action`.
- **Assumed, unconfirmed:** `modeCur` 1 is heating and 0 cooling (ha-bambulab's names; every recording so far shows
  1, idle and printing alike, in December). The bridge's air duct route uses these names; the snapshot sends
  `unknown` with the code until this step names them. Write down the mode the screen shows next to `modeCur`.

### 2. The part cooling fan (harmless)

- **Send:** `/api/printer/fan` with `{"fan":"part","percent":50}` (the bridge sends `M106 P1 S128` as a
  `gcode_line`), then `{"fan":"part","percent":0}`. Only steps of 10 %, as on the screen; there is no other fan.
- **At the printer:** the part cooling fan on the toolhead runs at about half speed and stops. Does the screen's fan
  page show 50 %?
- **Expected answer:** 200 within 15 s once a report shows the fan's target (`device.airduct.parts` id 16,
  `tar_state`) at 50, `reported_percent` the speed measured then (it may still be on the way); otherwise 504.
- **The recording must show:** `airduct.parts` id 16 `tar_state` and `state` after our command (does `tar_state`
  take 50, or only 0 and 100 as in the prints so far?), `cooling_fan_speed` (step 8 at 50 % expected), id 32 and
  `big_fan1_speed`/`big_fan2_speed` (should not move), the bytes of `fan_gear`; the printer's answer to our
  `gcode_line`.
- **Assumed:** `M106 P1` over `gcode_line` works while idle; `tar_state` shows the request in steps of 10. If it
  shows only 0 and 100, the confirmation must go by `state` instead (follow-up).

### 3. Air duct mode (harmless: a flap may move)

- **Send:** `/api/printer/airduct` with the mode the printer is not in (from step 1), then back. The bridge sends
  `{"print":{"command":"set_airduct","modeId":0|1,"submode":-1,…}}`.
- **At the printer:** the screen shows the new mode – **write down its name next to the id**: the names cooling and
  heating are not confirmed. Listen for the flap.
- **Expected answer:** 200 within 10 s.
- **The recording must show:** `device.airduct.modeCur` changing; the printer's answer to `set_airduct` (`result`,
  any `reason`); what changes in `parts` and in the `off` lists of `modeList`.
- **Assumed:** mode ids 0 and 1 as ha-bambulab names them, `submode` -1 accepted, the change allowed while idle.

### 4. Temperatures (low targets, then off)

- **Needs:** the plate confirmed clear in the bridge (`POST /api/plate/confirm`): a target above 0 is refused
  otherwise. **Before that, no released job in the queue, or `QUEUE_AUTOSTART=false`:** confirming the plate clear
  starts a released job by itself.
- **Why low:** nothing here needs heat. 40 °C for the bed and 120 °C for the nozzle show the target without filament
  oozing from the nozzle.
- **Send:** `/api/printer/temperature` with `{"heater":"bed","target":40}` (`M140 S40`), watch it rise in
  `GET /api/printer`, then `{"heater":"bed","target":0}`; the same with `{"heater":"nozzle","target":120}`
  (`M104 S120`) and 0. **After each off call, `GET /api/printer` must show the target 0 before you go on.**
- **At the printer:** the screen shows the targets; the heaters heat and switch off.
- **Expected answer:** 200 with `reported_target` the target and `off_at` 30 minutes later (`null` for 0) within
  10 s. A 504 says that the command went out and which target the printer reports.
- **The recording must show:** `bed_target_temper` and `nozzle_target_temper` at the new value in the next report;
  the packed `device.bed.info.temp` and `device.extruder.info[0].temp` (target in the high 16 bits) agreeing; the
  printer's answer to our `gcode_line` – does it carry our `sequence_id`, a `result`, a `return_code`?
- **Assumed:** `M104`/`M140` over `gcode_line` set the targets while idle and the next report shows them. The
  recordings hold answers only to the printer's own lines.

### 5. One G-code line (harmless lines)

- **Needs:** the plate confirmed clear in the bridge, and **no released job in the queue or `QUEUE_AUTOSTART=false`**
  (confirming the plate clear starts a released job by itself). The line takes only the allowlist with bounded
  values (the part cooling fan `P1`, `M400`, motors on and off, the progress shown): no move, no homing, no heat, no
  factor, refused with 400 otherwise, and it goes out in its checked form (the comment dropped). The power switch is
  its stop all the same.
- **Send:** `/api/printer/gcode` with `{"line":"M400","confirm":true}` (waits for moves to end: nothing happens
  while idle). Then `{"line":"M106 P1 S128","confirm":true}` and `{"line":"M107 P1","confirm":true}`.
- **At the printer:** nothing for `M400`; the part cooling fan at about half speed, then off.
- **Expected answer:** 202 with `status` `sent`; `printer_reply` `success` (the printer answered our sequence id
  within 3 s) or `none`.
- **The recording must show:** the answer to our `gcode_line` (our `sequence_id`? `result`, `return_code`); for
  `M106 P1` the part fan's entry in `airduct.parts` and `cooling_fan_speed` moving. The other fan indices (`P2`,
  `P3`) stay off the list until a recording of the screen's own fan controls shows what they drive on the P2S
  (to-do `snapshot-fans-airduct-recording`).
- **Assumed:** the printer answers a `gcode_line` from the bridge under the bridge's `sequence_id`.

### 6. Homing and jogging from the printer's own screen (record only; the bridge sends nothing)

- **Why:** the bridge has no moves and no homing yet. The P2S announces both as commands of their own (`fun` bits 32
  and 38) that no recording shows; this step records what the screen sends and reports, so that they can be built
  (to-do `extended-control-moves-after-recording`).
- **Needs:** the plate empty – homing probes Z with the nozzle on the bed. Label `ap42-screen-moves`.
- **Do at the screen:** home all axes once; then jog X, Y and Z by one step each, the bed down first. Note the time of
  each.
- **The recording must show:** the commands the screen publishes (topic `request`: names, fields, sequence ids),
  `home_flag` before, during and after homing (its low bits per axis), `print_real_action` and `stg_cur` while
  homing, `device.toolhead.pos_x/y/z` during and after each jog (does a report show the motion over?), and what a
  jog right after switching on, before homing, does or reports.

### 7. Unload and load a slot (the nozzle heats to about 250 °C; minutes)

- **Why last:** the nozzle heats to the middle of the slot's range and the printer purges filament into its chute;
  spike B saw about 65 s to unload and 155 s to load from the screen.
- **Send:** `/api/printer/unload` (no body). The bridge sends `ams_change_filament` with `ams_id` the unit of the
  loaded slot, `slot_id` 255, `target` 255, `curr_temp` and `tar_temp` the middle of that slot's range. Wait until the
  slot's `in_use` is `false` in `GET /api/printer`. Then `/api/printer/load` with `{"ams_id":0,"tray_id":<slot>}`:
  `ams_id`, `slot_id`, `target` = unit × 4 + slot, `curr_temp` and `tar_temp` the middle of the slot's range. Not
  while the AMS reads a freshly inserted spool: the bridge refuses then.
- **At the printer:** the screen shows the same unload and load as from its own menu; the purge; **whether the screen
  waits for a confirmation at the end** (as it did for the external spool: `ams_control` `resume` and `done`) – the
  bridge cannot give one, so write down what it asks and whether the change ends without it.
- **Expected answer:** 202 `started` within 15 s, once a report shows the change towards the slot (`ams.tray_tar`) or
  away from it. Until the change is over, the bridge answers 409 to every other command that heats or feeds, and the
  queue starts nothing.
- **The recording must show:** the printer's answer to our `ams_change_filament` (`result`, `errno`, `reason`);
  `ams_status` 258 → 259 → 260 → 0 for the unload and 261 → 262 → 263 → 768 for the load; `ams.tray_tar`, `tray_now`,
  `device.extruder.info[0].snow`; the nozzle target during the change (255, then the change temperature, 0 at the end
  in `filament-change`).
- **Assumed:** the fields and values (OpenBambuAPI's `target`, `curr_temp`, `tar_temp`, ha-bambulab's `ams_id` and
  `slot_id`, the values of the screen's own echoes in `filament-change`); a load answered `fail` that goes on all the
  same, as the screen's did – the bridge ignores a plain `fail` and goes by the reports, only `ERROR STATE` refuses;
  `ams_status` stays at high byte 1 for the whole change and ends at 768 or 0; the printer does not need the
  `ams_select_slot` the screen sent before each change; an AMS load needs no confirmation at its end.

### What to bring back

| Step | Answer of the bridge | Seen at the printer | Recording label |
| --- | --- | --- | --- |
| 1 – look | – | | `ap42-look` |
| 2 – fan | | | `ap42-fan` |
| 3 – air duct | | | `ap42-airduct` |
| 4 – temperatures | | | `ap42-temperatures` |
| 5 – G-code line | | | `ap42-gcode` |
| 6 – homing and jogging at the screen | – | | `ap42-screen-moves` |
| 7 – unload, load | | | `ap42-filament` |

Every assumption that held is marked confirmed in the header of `src/services/printer/commands.ts`; one that failed
is corrected there and in scope section 4, and the tests change with it. Not part of the session: whether the touch
panel gets loading and unloading (an open decision of the owner).
