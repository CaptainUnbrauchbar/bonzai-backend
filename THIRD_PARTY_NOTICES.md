# Third-party notices

What this repository took from other projects, from where, and under which licence. Dependencies installed by npm
bring their own licences in `node_modules/` and are not listed here; files vendored unchanged into `public/` have
their notice beside them (`public/device/vendor/NOTICE`). The licence rule is in `docs/OPEN_SOURCE.md` of the main
repository: no code from AGPL or GPL projects (Bambu Studio and OrcaSlicer among them) or from projects without a
licence.

## ha-bambulab (MIT)

- **Source:** https://github.com/greghesp/ha-bambulab, read at commit `044599cd04278756540d2628e8681ee36af9d29a`
  (`main` on 2026-12-18).
- **Used in:** `src/services/printer/commands.ts`, the payloads of the extended control (AP-42).
- **What was taken:** the printer's commands and payload fields as ha-bambulab sends them. These are facts about the
  printer's protocol; no function, structure or comment of ha-bambulab was copied, and the code around them is our
  own:
  - The jog sequence (`MOVE_AXIS_GCODE` in `custom_components/bambu_lab/pybambu/commands.py`): the seven G-code
    commands and their order: `M211 S`, `M211 X1 Y1 Z1`, `M1002 push_ref_mode`, `G91`, `G1 <axis><distance>
    F<speed>`, `M1002 pop_ref_mode`, `M211 R`. The bridge chooses its own speeds (3000 mm/min for X and Y, 600 for
    Z), its own step format (one decimal) and its own limit (at most 10 mm). Homing is the plain `G28`
    (`HOME_GCODE`).
  - The airduct command (`AIRDUCT_SET_MODE_TEMPLATE` in `commands.py`, `AIRDUCT_MODES` in `const.py`): the command
    name `set_airduct`, the fields `modeId` and `submode` with `submode` -1, mode id 0 for cooling and 1 for heating.
  - The fan indexes of `M106` (`fan_percentage_to_gcode` in `utils.py`): `P1` for the part cooling fan and `P2` for
    the auxiliary fan, the speed as 0–255. The bridge does not round to tens of percent, as ha-bambulab does, and
    builds no `P3` or `P10`.
  - The nozzle and bed temperatures as `M104 S<t>` and `M140 S<t>` (`set_temperature_to_gcode` in `utils.py`), plain
    G-code.
  - The fields `ams_id` and `slot_id` of `ams_change_filament` (`SWITCH_AMS_TEMPLATE` in `commands.py`).

```
MIT License

Copyright (c) 2023 ha-bambulab contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Consulted, nothing taken but facts

- **OpenBambuAPI** (https://github.com/Doridian/OpenBambuAPI, `mqtt.md`, GFDL-1.3): the printer's MQTT commands and
  report fields (`gcode_line`, the fields `target`, `curr_temp` and `tar_temp` of `ams_change_filament`, the fan
  report fields). Facts only; no text of it is reproduced.
