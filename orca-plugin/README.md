# bruno filament sync – the OrcaSlicer plug-in

The filament list of the bridge's printer preset in OrcaSlicer follows the AMS (AP-37, issue #65 of `bruno`). One
file, `bruno_filament_sync.py`, MIT, for OrcaSlicer 2.5.4 (the pinned version), on the Windows desktop where the
owner slices in stealth mode without Bambu's network plug-in. It brings two capabilities:

- **Printer agent "bruno bridge":** chosen in the bridge's printer preset, it shows OrcaSlicer the AMS that the
  bridge reports, so OrcaSlicer's own **AMS sync button** appears next to the filament list's + and − and sets the
  number of filament slots and their colours on one click.
- **Script "bruno filament sync":** right after that click it moves each slot that still holds OrcaSlicer's own
  pick (a system preset or `Generic <material>`) to the preset the bridge names for the spool, or else to your own
  filament preset with the spool's filament ID. The colours stay. A slot you changed by hand is left alone.
  *Run* opens a small window with one row per spool, what *Sync now* would do, and the *Sync now* button.

It talks to the bridge at the preset's **print host** with the preset's **API key**, the same ones the upload uses:
there is no second place for the address or the key. The upload itself is unchanged (`.gcode.3mf` to the bridge,
into the queue); the bridge's pre-flight still checks the file's filaments against the slots before every start.

As decided on 2026-12-17 (`docs/DECISIONS.md` of `bruno`): an empty slot is skipped, so the project's numbers do
not match the AMS slots, and two identical spools appear twice. The pre-flight maps by material and colour, so the
number does not matter.

## The printer preset (already set up – do not change)

- The printer preset **Bambu Lab P2S Bridge** (a copy of the Bambu P2S preset): *Printer settings › Basic
  information › Advanced*: **Use 3rd-party print host** on.
- Its print host (the Wi-Fi icon in the *Printer* header of the *Prepare* tab): host type **OctoPrint**,
  **Hostname, IP or URL** `https://<server>.<tailnet>.ts.net`, **API Key** the bridge's `SLICER_TOKEN`, **Device
  UI** `https://<server>.<tailnet>.ts.net/device?theme=dark` (the bridge's device page).
- *Preferences*: **Use printer agents instead of print hosts** stays **off** (otherwise the Print button would
  open Bambu's send dialog instead of the upload).

## Install (first time)

1. OrcaSlicer: **File › Plugins › Install local plugin** (the way spike E2 took live; OrcaSlicer's wiki names it
   *Plugins* › split button *Browse plugins* › *Install local plugin*), and pick
   `orca-plugin/bruno_filament_sync.py` from a checkout of `bruno-bridge`. OrcaSlicer copies it into the folder
   `bruno_filament_sync` under `orca_plugins` in its data folder (the wiki's `data_dir()/orca_plugins/`; on Windows
   `%APPDATA%\OrcaSlicer\orca_plugins\`; *Help › Show Configuration Folder* opens the data folder).
2. OrcaSlicer asks for **threads**: allow (without them nothing happens in the background). Tick **Activate** if
   the plug-in is not active; both capabilities (*bruno filament sync*, *bruno bridge printer agent*) stay ticked.
3. Network: in the Plugins window select *bruno filament sync*, tab **Permissions**, add the print host's address
   without a path, `https://<server>.<tailnet>.ts.net`. (Or answer *Yes* when OrcaSlicer asks at the first
   request; that first request is refused, the next one works.)
4. The printer preset **Bambu Lab P2S Bridge** › *Basic information › Advanced* › **Printer Agent: bruno bridge**.
   Save the preset.

Nothing needs to go into the plug-in's *Config* tab.

### Coming from the spike ("Bonzai Filament Sync")

The spike registered the printer agent `bonzai-bridge` ("Bonzai Bridge"); the product registers `bruno-bridge`
("bruno bridge"). The preset stores the agent's id, so it keeps naming the old one until you change it, once:

1. Plugins window: select **Bonzai Filament Sync** and untick its script capability (*Bonzai Filament Sync*), so
   that it runs no automatic full syncs while the agent is switched. Leave its printer agent ticked for now.
2. Install this plug-in as above (steps 1–3); for a while both plug-ins are listed.
3. In the preset choose **Printer Agent: bruno bridge** and save the preset (step 4).
4. Plugins window: right-click **Bonzai Filament Sync** › **Delete**.

In this order the preset never names a missing plug-in, and the spike's script never acts on the new agent's list. The spike's config (`bridge_url`, `key`, pointing at the
spike's slots server) is not needed any more. Should OrcaSlicer still report a missing plug-in for the preset,
open the preset's *Plugin configuration* group (Advanced mode) and remove the entry of the old plug-in.

## Does it work?

Select the preset **Bambu Lab P2S Bridge**, then *File › New project* and press the **AMS sync** icon next to the
filament list's + and −: one filament slot per spool appears, in the AMS order (A1 … A4, B1 …, then the external
spool), each with the spool's colour.

The plug-in writes to OrcaSlicer's Python log, `%APPDATA%\OrcaSlicer\log\python_<date>_<pid>.log`; each line
starts with `[bruno-filament-sync]`. It never writes the key there.

| You see | Meaning |
| --- | --- |
| `loaded, version 0.3.1, Python 3.x.y` | the plug-in is loaded (note the Python version) |
| `printer agent: connect_printer for device … (print host https://…, API key passed)` | OrcaSlicer handed the agent the preset's print host and key |
| `bridge at https://… (address from …, key from …)` | where the plug-in talks to, and where it took the address and the key from |
| `printer agent: device … connected (bridge reachable)`, then `status to …: A1 PLA/…` | the bridge answered; the AMS reaches OrcaSlicer |
| `sync (…)` with one line per slot | the upgrade to your presets after OrcaSlicer's sync |
| `upgrade after OrcaSlicer's AMS sync dropped: …` | an opened project or another printer preset came right after; nothing changed by itself |

Problems appear once each as a notification in OrcaSlicer (English or German, as OrcaSlicer's language) and in the
log, and once more when they are over ("the bridge answers again", after three answers in a row, so a bridge that
comes and goes gives one warning, not a series):

| Notification | What to do |
| --- | --- |
| the printer preset has no print host | enter the bridge's address in the print host |
| OrcaSlicer blocked the network access to … | add the address in *Plugins › bruno filament sync › Permissions* |
| the bridge refused the API key (HTTP 401) | enter the bridge's `SLICER_TOKEN` as the print host's API key |
| cannot reach the bridge at … | the bridge or the tailnet is away; the AMS list stays as it is |
| the bridge sends a newer printer snapshot (version n) | update the plug-in (below) |
| … sent the plug-in to another address (HTTP 30x) | the print host redirects (e.g. `http` to `https`, or a path): enter the address it redirects to as the print host; the plug-in never sends the key elsewhere |
| OrcaSlicer did not let the plug-in set your own filament presets | pick the presets in the slots by hand; *Run* lists which preset belongs to which slot. Tell the agent: the plug-in then cannot select presets on this OrcaSlicer |

### If OrcaSlicer hangs

Should OrcaSlicer stop responding after a step with the plug-in:

1. End OrcaSlicer (Task Manager › *End task*). Unsaved changes are lost.
2. While it is closed, delete the plug-in's folder `bruno_filament_sync` under `orca_plugins` in OrcaSlicer's data
   folder (on Windows `%APPDATA%\OrcaSlicer\orca_plugins\bruno_filament_sync\`).
3. Start OrcaSlicer. The Plugins window offers to remove the plug-in whose files are gone; accept. Set the
   preset's *Printer Agent* back to its default and save the preset.
4. Tell the agent the step and send the last `[bruno-filament-sync]` lines of the log.

## Update and remove

- **Update:** pull the checkout, then in the Plugins window right-click *bruno filament sync* › **Reinstall** (or
  *Install local plugin* with the new file). OrcaSlicer asks for the permissions again; restart OrcaSlicer if the
  window still shows the old version. The preset keeps its printer agent.
- **Remove:** first set the preset's *Printer Agent* back to its default (empty) and save it, then right-click
  *bruno filament sync* › **Delete**. The preset then behaves as before the plug-in: upload only, no AMS.

## Config (all optional)

The *Config* tab of *bruno filament sync* (a JSON editor; it saves only a complete, valid JSON document):

| Key | Default | Meaning |
| --- | --- | --- |
| `bridge_url` | `""` | empty: the preset's print host. Only to talk to another address than the upload |
| `key` | `""` | empty: the preset's API key. Only to use another key |
| `poll_seconds` | `5` | seconds between two requests to the bridge while the agent is connected (2–60) |
| `upgrade_after_sync` | `true` | `false`: no upgrade by itself after OrcaSlicer's sync, only through *Run* |
| `include_external_spool` | `true` | the external spool becomes the last filament |
| `printer_preset_match` | `"Bridge"` | *Run* on a printer preset without the agent acts only if its name contains this |
| `model_id` | `"N7"` | OrcaSlicer's model id of the P2S, announced only when the preset has no print host |
| `bambu_filament_ids` | `""` | path of OrcaSlicer's `resources/printers/bambu_filament_ids.json`; empty: found next to OrcaSlicer's Python |

## Which preset a slot gets

Per spool, in this order, among the presets the slot's dropdown offers (compatible with the printer, visible):

1. the preset the bridge names (`slicer_preset`): its exact name, else its alias, else its name without
   OrcaSlicer's printer suffix (`Generic PCTG` finds `Generic PCTG @BBL P2S`), not case-sensitive – and only if
   that preset's filament type is the material the slot reports (`TPU-AMS` fits a TPU preset; unknown on either
   side does not fit). Otherwise rule 2 decides, and the reason in the log and in *Run* says which preset was refused
   for which material;
2. a preset with the spool's filament ID (Bambu's `tray_info_idx`, e.g. `GFG97`, or OrcaSlicer's own `OF…` id for
   it from `bambu_filament_ids.json`), your own presets first – a preset you saved from a system preset inherits
   its filament ID;
3. a `Generic <material>` preset.

After OrcaSlicer's sync only rule 1 or rule 2 with your own preset replace OrcaSlicer's pick (never another system
preset); *Run* without the printer agent selects per slot by all three rules (it cannot add or remove slots or set
colours). The upgrade runs by itself only right after a click on OrcaSlicer's sync button changed the number or the
colours of the slots, and then only for the slots that hold OrcaSlicer's own pick. It never runs by itself for an
opened project, another printer preset, a saved preset or a preset you picked by hand. A click on the sync button
while the AMS has not changed changes neither number nor colours, so the upgrade does not follow it: use *Run*. A
spool without a filament ID or material gets no slot from OrcaSlicer's sync and is not counted.

Not shown: an AMS HT (the bridge reports it as unit 128 and up). Colours come only from OrcaSlicer's own sync;
2.5.4 offers script plug-ins no way to set them.

## What the plug-in reads from the bridge

`GET <print host>/api/printer` with the key in `X-API-Key`, as OrcaSlicer's upload sends it, and to nowhere else:
a redirect is not followed, and certificates are checked. The slicer token may read it (`docs/ARCHITECTURE.md`,
"Device page"). Time limits: 3 s to connect and per read, 8 s for the whole request; at most 1 MB. While the agent
is connected every `poll_seconds`, and OrcaSlicer counts the device as gone after 30 s without a message. An answer
with `NaN` or `Infinity` counts as unreadable.

The address: the plug-in's `bridge_url` if set, else the print host of a printer preset that chose the agent (it
carries the scheme you typed), else what OrcaSlicer passes the agent; an `https` print host is never used as `http`,
and port 443 means `https`.

- `schema_version`: must be 1. A newer version stops the sync with the notification above; an older or missing
  one counts as "not a printer snapshot". New fields do not matter.
- Per AMS unit (`ams[]`, `id` 0–3) and tray (`trays[]`, `slot` 0–3), and for `external_spool`: `present`,
  `material`, `name`, `color_hex`, `remain_percent`, `filament_id`, `slicer_preset`; per unit `humidity_percent`
  and `temperature`; `state`, `temperatures.nozzle`/`bed`, `firmware.printer`.

### `slicer_preset`: what the bridge sends

The bridge sends it since its pull request 91 (after v0.4.0, to-do `bridge-orca-preset-per-slot`); the names come
from the app (to-do `inventory-orca-preset-name`), whose release v1.9.0 and older have no such field. Until the
app's next release is installed, every name is `null` and rule 2 decides as before.

| | |
| --- | --- |
| Name | `slicer_preset` |
| Where | on every tray of `ams[].trays[]` and on `external_spool` – next to `filament_id` (`filamentFields` in `src/shared/printer.ts`) |
| Type | `string`, nullable, optional: added without raising `schema_version`, like `filament_id` |
| Value | the name of the OrcaSlicer filament preset that the filament type of the spool assigned to this position carries in the app's inventory, as the owner typed it there (trimmed, one line, at most 120 characters – the bridge drops a name that breaks this) |
| `null` or absent | the position is empty or not reported occupied, no spool is assigned to it, its filament type names no preset, the spool's material is not the one the position reports (unknown on either side counts as different), or the slot values are not the printer's right now |
| Access | as the rest of the snapshot: admin, panel, slicer |

The plug-in matches it as described above (exact, alias, without the printer suffix), checks the preset's filament
type against the slot's material itself (a check on both sides: a stale assignment in the bridge must not put a PLA
preset on a PETG slot), and falls back to `filament_id` when it is `null`, names no preset the slot offers or names
one for another material, so the bridge needs no knowledge of OrcaSlicer's preset list.
`fixtures/bridge-mock-snapshot.json` is the answer of a bridge with `MOCK_HARDWARE=true` and the fake app's spools
assigned (A1 by its Bambu spool ID, A2 by hand); refresh it the same way when the snapshot gains a field the
plug-in reads.

## Live checks for the owner (about twenty minutes)

These need OrcaSlicer; the tests cannot prove them. Watch the sidebar, OrcaSlicer's notifications and the log. Save
any project you care about before you start; keep *If OrcaSlicer hangs* (above) at hand.

1. **Load (harmless):** with the project saved, install (or switch from the spike). The log shows `loaded, version
   0.3.1, Python 3.x.y` and `printer agent 'bruno-bridge' loaded`. Note the Python version.
2. **The preset's address and key:** select *Bambu Lab P2S Bridge*. Expected: `connect_printer for device …`, `bridge
   at https://… (address from the printer preset, key from the printer preset)`, then `connected` and `status to …`;
   the AMS sync icon is next to + and −. If a line shows `http://…:443`: stop here and tell the agent (the plug-in
   should never take the https print host as http); until it is fixed, put the print host's full `https://…`
   address into the plug-in's Config as `bridge_url`.
3. **OrcaSlicer's sync:** *File › New project*, press the sync icon: one slot per spool, AMS order, the right
   colours, the empty slot skipped.
4. **Your own preset that inherits from a system preset:** in a slot that shows a system preset (e.g. *Generic
   PCTG @BBL P2S*) change one value in the filament settings and save it as a preset of your own (e.g. *My PCTG*).
   *File › New project*, press sync. Expected within about 2 s: that slot switches to *My PCTG*, the notification
   "After the AMS sync: 1 slot(s) set to your own filament preset", and the colour stays.
5. **A slot changed by hand stays:** in that slot choose the system preset *Generic PCTG @BBL P2S* again by hand,
   add an object and wait 15 s: it stays *Generic PCTG @BBL P2S*.
6. **Selecting the printer:** select another printer preset: its list stays as it is. Then *Bambu Lab P2S Bridge*
   again: `disconnect_printer`, `connect_printer` in the log, and no slot changes by itself; *File › New project*
   and sync: the list and your preset as in steps 3–4.
7. **An opened project stays:** make a project whose slots hold the system presets in the AMS's number and colours:
   *File › New project*, sync, set the slot of step 4 back to *Generic PCTG @BBL P2S* by hand, save it (e.g.
   `stock-presets.3mf`). *File › New project*, then open `stock-presets.3mf`: every slot keeps its system preset,
   no notification.
8. **An unsaved filament edit:** change a value in the filament settings of slot 1 without saving it, then
   *File › New project* and sync. OrcaSlicer may ask what to do with the unsaved change; answer it. Expected:
   OrcaSlicer stays responsive; note whether the slot switched and what the log says (`cancelled` or `set`).
9. **An AMS change:** pull or swap a spool. Within about 5 s a new `status to …` line; press sync: the list
   follows, and your preset follows for its spool.
10. **A second AMS** (only if one is connected): its slots B1 … come after A4 and before the external spool.
    Without one, skip it.
11. **A refused key:** add one character to the print host's API key, wait 10 s: the notification "the bridge
    refused the API key (HTTP 401)"; undo it: "the bridge answers again" within about 15 s.
12. **The bridge away:** stop the bridge on the server (or take the server off the tailnet) for a minute. One
    notification "cannot reach the bridge"; meanwhile move the 3D view and open menus: OrcaSlicer stays responsive.
    Start the bridge again: "the bridge answers again".
13. **Run, late and with the project saved:** *Plugins › bruno filament sync › Run*. Expected: the window opens at
    once and OrcaSlicer stays responsive; a moment later one row per spool with what *Sync now* would do. *Sync
    now* says "Nothing to change …" after step 4, or sets the slots. If OrcaSlicer freezes: *If OrcaSlicer hangs*.
14. **Close and restart:** close OrcaSlicer: it closes without hanging. Start it again: step 1's lines and step 2's
    connection come back, and no slot changes by itself.
15. **The upload** is unchanged: slice, upload; the job is in the bridge's queue.

Tell the agent the Python version from step 1 and any step that looked different; the log lines with
`[bruno-filament-sync]` say why.

## Development

```
cd orca-plugin
python -m unittest -v          # Python 3.11 or newer; on Windows also: py -3.12 -m unittest -v
```

The tests need no OrcaSlicer and no network beyond 127.0.0.1: the plain functions directly, the OrcaSlicer side
against a stub of the `orca` module that knows only the names the plug-in uses. They are not part of the bridge's
`npm run check`, which would then need a Python wherever it runs; run them after every change here.

- `bruno_filament_sync.py`: the plug-in. Only the standard library; the OrcaSlicer part is behind `if orca is not
  None`, so the file imports anywhere. It is written against OrcaSlicer's documented plug-in API (the wiki's
  plug-in development reference and `docs/HLSD` of the release) and what spikes E and E2 confirmed live
  (`spikes/README.md`); no OrcaSlicer code is copied. The header's `name` and the agent's id `bruno-bridge` are
  what presets store: changing either means a one-time switch for the user, as above.
- `test_bruno_filament_sync.py`: the tests. `fixtures/`: the AMS of 2026-12-16 as a snapshot, a snapshot the
  bridge itself answered with `MOCK_HARDWARE=true`, and a map in the shape of `bambu_filament_ids.json` with
  invented ids.

Threads: OrcaSlicer calls the agent, fires lifecycle events, calls *Run* (`execute()`, on its main/UI thread as
OrcaSlicer's wiki says) and delivers the window's messages on its UI thread; the plug-in only reads presets, records
a request and wakes its own thread there, and never waits: `execute()` opens the window and returns. The agent's
own thread fetches the bridge; the script's own thread runs the upgrade and *Run*'s work and posts the result to
the window (`win.post`, as the wiki advises). `begin_update()` runs only on that thread; the wiki does not say
where it may run, so if OrcaSlicer refuses it there, the plug-in says so once and the presets are picked by hand.
