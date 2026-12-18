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
(`docs/ARCHITECTURE.md`, "Extended control"). The steps go from harmless to the ones that move, heat or feed; each
says why it needs what it needs.

**Before you start:** the printer idle (`IDLE`, `FINISH` or `FAILED`), **the build plate empty**, two spools in the
AMS whose material is set, and for step 8 one AMS slot loaded (from the screen, or step 8 loads one first).

### 1. Look only: what the idle printer reports

- **Send:** nothing; the recorder's `pushall` is enough.
- **At the printer:** note which airduct mode the screen shows (cooling or heating) and what its fan page shows.
- **The recording must show:** `cooling_fan_speed`, `big_fan1_speed`, `big_fan2_speed`, `heatbreak_fan_speed`,
  `fan_gear`, `aux_part_fan`, `device.airduct` (`modeCur`, `modeList`, `parts`), `home_flag`,
  `device.toolhead.pos_x/y/z`, `print_real_action`.
- **Assumed:** `modeCur` 1 is heating and 0 cooling (ha-bambulab's names; every recording so far shows 1, in
  December). Write down the mode the screen shows next to `modeCur`.

### 2. Fans (harmless)

- **Send:** `/api/printer/fan` with `{"fan":"part","percent":50}` (the bridge sends `M106 P1 S128` as a
  `gcode_line`), then `{"fan":"part","percent":0}`; the same with `"aux"` (`M106 P2`).
- **At the printer:** the part cooling fan on the toolhead runs at about half speed and stops; with `aux`, the
  auxiliary fan of the airduct. Does the screen's fan page show the same?
- **Expected answer:** 200 with `reported_percent` 47 or 53 (0 after the stop) within 15 s, otherwise 504.
- **The recording must show:** `cooling_fan_speed` 7 or 8 at 50 %, back to 0; `big_fan1_speed` likewise for `aux`;
  whether `big_fan2_speed` still mirrors `big_fan1_speed` (it did in all 5512 reports so far); `airduct.parts` id 16
  and 32 (`tar_state`, `state`) and the bytes of `fan_gear`; the printer's answer to our `gcode_line`.
- **Assumed:** `M106 P1`/`P2` over `gcode_line` work while idle; `P2` is the airduct's auxiliary fan; the reported
  step reaches the speed within 15 s (in `print-ams` the step took about 8 s from 15 to 1). If `airduct.parts`
  `tar_state` shows the speed at once, it could confirm a fan faster than the step does.

### 3. Airduct mode (harmless: a flap may move)

- **Send:** `/api/printer/airduct` with the mode the printer is not in (from step 1), then back. The bridge sends
  `{"print":{"command":"set_airduct","modeId":0|1,"submode":-1,…}}`.
- **At the printer:** the screen shows the new mode; listen for the flap.
- **Expected answer:** 200 within 10 s.
- **The recording must show:** `device.airduct.modeCur` changing; the printer's answer to `set_airduct` (`result`,
  any `reason`); what changes in `parts` and in the `off` lists of `modeList`.
- **Assumed:** mode ids 0 cooling and 1 heating, `submode` -1 accepted, the change allowed while idle.

### 4. Temperatures (low targets, then off)

- **Why low:** nothing here needs heat. 40 °C for the bed and 120 °C for the nozzle show the target without filament
  oozing from the nozzle.
- **Send:** `/api/printer/temperature` with `{"heater":"bed","target":40}` (`M140 S40`), watch it rise in
  `GET /api/printer`, then `{"heater":"bed","target":0}`; the same with `{"heater":"nozzle","target":120}`
  (`M104 S120`) and 0.
- **At the printer:** the screen shows the targets; the heaters heat and switch off.
- **Expected answer:** 200 with the target within 10 s.
- **The recording must show:** `bed_target_temper` and `nozzle_target_temper` at the new value in the next report;
  the packed `device.bed.info.temp` and `device.extruder.info[0].temp` (target in the high 16 bits) agreeing; the
  printer's answer to our `gcode_line` – does it carry our `sequence_id`, a `result`, a `return_code`?
- **Assumed:** `M104`/`M140` over `gcode_line` set the targets while idle and the next report shows them. The
  recordings hold answers only to the printer's own lines.

### 5. One G-code line (harmless lines)

- **Needs:** the plate confirmed clear in the bridge (`POST /api/plate/confirm`): the bridge does not read the line,
  so it treats every line as one that could move the nozzle.
- **Send:** `/api/printer/gcode` with `{"line":"M400","confirm":true}` (waits for moves to end: nothing happens
  while idle). Then `{"line":"M106 P3 S128","confirm":true}` and `{"line":"M106 P3 S0","confirm":true}` to see what
  `P3` drives on the P2S.
- **At the printer:** nothing for `M400`; for `P3`, which fan runs, if any.
- **Expected answer:** 202 with `status` `sent`; `printer_reply` `success` (the printer answered our sequence id
  within 3 s) or `none`.
- **The recording must show:** the answer to our `gcode_line` (our `sequence_id`? `result`, `return_code`); for `P3`
  which of `big_fan1_speed`, `big_fan2_speed` and `airduct.parts` move.
- **Assumed:** the printer answers a `gcode_line` from the bridge under the bridge's `sequence_id`; `P3` is no fan of
  the P2S itself (the bridge builds no chamber fan; its chamber fan is an optional add-on).

### 6. Homing (the nozzle goes down onto the bed)

- **Why the plate must be clear:** `G28` probes Z with the nozzle on the bed; anything lying there is hit. The bridge
  refuses unless the plate is confirmed clear – look at the plate yourself as well.
- **Send:** `/api/printer/home` (no body): `G28`.
- **At the printer:** X, Y and Z home; note how long it takes.
- **Expected answer:** 202 `sent`.
- **The recording must show:** `print_real_action` during homing (the plate scan takes 1 for homing), the low bits of
  `home_flag` before and after, `device.toolhead.pos_x/y/z` during and after, `stg_cur` and `mc_print_stage`, the
  answer to our `gcode_line`.
- **Assumed:** `G28` over `gcode_line` homes all axes while idle. If a field shows homing running and done, homing
  can be confirmed instead of only sent (follow-up).

### 7. Moves (small steps, after homing)

- **Needs:** the plate clear, as for homing: a move can drive the nozzle into a part.
- **Send, one at a time**, waiting until the head stands still: `/api/printer/move` with
  `{"axis":"z","distance_mm":10}` (the bed 10 mm down: the safe direction first), `{"axis":"x","distance_mm":10}`,
  `{"axis":"x","distance_mm":-10}`, `{"axis":"y","distance_mm":10}`, `{"axis":"y","distance_mm":-10}`,
  `{"axis":"z","distance_mm":-10}`. The bridge sends the jog sequence ha-bambulab uses: `M211 S`, `M211 X1 Y1 Z1`,
  `M1002 push_ref_mode`, `G91`, `G1 <axis><step> F3000` (Z: `F600`), `M1002 pop_ref_mode`, `M211 R`.
- **At the printer:** each step moves 10 mm; a positive Z step lowers the bed.
- **Expected answer:** 202 `sent`.
- **The recording must show:** `device.toolhead.pos_x/y/z` (metres) changing by 0.010 per step – then a move could be
  confirmed by the position (follow-up); the answer to our `gcode_line`.
- **Assumed:** the macro runs on the P2S; the speeds are fine; positive Z lowers the bed; a step beyond the soft
  limits stops at them. **Optional, only with a reason to know:** whether a move runs at all after the printer was
  switched on and not homed (the bridge does not check homing; `home_flag` might tell).

### 8. Unload and load a slot (the nozzle heats to about 250 °C; minutes)

- **Why last:** the nozzle heats to the middle of the slot's range and the printer purges filament into its chute;
  spike B saw about 65 s to unload and 155 s to load from the screen.
- **Send:** `/api/printer/unload` (no body). The bridge sends `ams_change_filament` with `ams_id` the unit of the
  loaded slot, `slot_id` 255, `target` 255, `curr_temp` and `tar_temp` the middle of that slot's range. Wait until the
  slot's `in_use` is `false` in `GET /api/printer`. Then `/api/printer/load` with `{"ams_id":0,"tray_id":<slot>}`:
  `ams_id`, `slot_id`, `target` = unit × 4 + slot, `curr_temp` and `tar_temp` the middle of the slot's range.
- **At the printer:** the screen shows the same unload and load as from its own menu; the purge; whether the screen
  asks for anything at the end (as it did for the external spool: `ams_control` `resume` and `done`).
- **Expected answer:** 200 `started` within 15 s. Until the change is over, the bridge answers 409 to every other
  command that moves, heats or feeds, and the queue starts nothing.
- **The recording must show:** the printer's answer to our `ams_change_filament` (`result`, `errno`, `reason`);
  `ams_status` 258 → 259 → 260 → 0 for the unload and 261 → 262 → 263 → 768 for the load; `ams.tray_tar`, `tray_now`,
  `device.extruder.info[0].snow`; the nozzle target during the change.
- **Assumed:** the fields and values (OpenBambuAPI's `target`, `curr_temp`, `tar_temp`, ha-bambulab's `ams_id` and
  `slot_id`, the values of the screen's own echoes in `filament-change`); a load answered `fail` that goes on all the
  same, as the screen's did – the bridge ignores a plain `fail` and goes by the reports, only `ERROR STATE` refuses;
  `ams_status` stays at high byte 1 for the whole change and ends at 768 or 0; the printer does not need the
  `ams_select_slot` the screen sent before each change; an AMS load needs no confirmation at its end.

### What to bring back

| Step | Answer of the bridge | Seen at the printer | Recording label |
| --- | --- | --- | --- |
| 1 – look | – | | `ap42-look` |
| 2 – fans | | | `ap42-fans` |
| 3 – airduct | | | `ap42-airduct` |
| 4 – temperatures | | | `ap42-temperatures` |
| 5 – G-code line | | | `ap42-gcode` |
| 6 – homing | | | `ap42-home` |
| 7 – moves | | | `ap42-moves` |
| 8 – unload, load | | | `ap42-filament` |

Every assumption that held is marked confirmed in the header of `src/services/printer/commands.ts`; one that failed
is corrected there and in scope section 4, and the tests change with it. Not part of the session: whether the touch
panel gets loading and unloading (an open decision of the owner).
