# Server provisioning (Ansible)

Sets up the home server at the printer: a Debian 13 "trixie" amd64 machine without desktop. The playbook runs
**on the server itself** against localhost (`ansible_connection=local`); the Windows development machine cannot be
an Ansible control node. Services are plain systemd services, no containers.

Roles, in the order of `site.yml`: `base`, `nfc`, `node`, `bridge`, `bluetooth`, `tailscale_serve`, `backup`,
`go2rtc`, `kiosk`.

## Get the checkout onto the server

The repository is private and the server has no GitHub credentials, and gets none. The checkout comes over as a
**git bundle** from the development machine; the `bridge` role then installs the bridge from that checkout
(decision B11 in `docs/DEVELOPMENT_PLAN.md`), and npm fetches the dependencies from the public registry.

On the development machine, in the main repository:

```sh
git -C bridge fetch origin
git -C bridge bundle create bb.bundle origin/main
scp bridge/bb.bundle <user>@<server>:/tmp/
```

On the server, the first time (later only the last two commands):

```sh
git init -b main ~/bruno-bridge
git -C ~/bruno-bridge fetch --update-head-ok /tmp/bb.bundle refs/remotes/origin/main:refs/heads/main
git -C ~/bruno-bridge reset --hard main
```

`git` and `ansible-core` are installed by the answer file of the Debian installer (main repository, `server/`);
otherwise `sudo apt install git ansible-core`. The roles use built-in modules only.

## Run it

```sh
cd ~/bruno-bridge/deploy/ansible
ansible-playbook site.yml --check --diff   # look first, change nothing
ansible-playbook site.yml                  # all roles
ansible-playbook site.yml --tags bridge    # one role by its tag
```

The play uses `become: true`; add `-K` (`--ask-become-pass`) if sudo asks for a password. A second run must report
`changed=0` (exception: the apt cache refresh counts as a change when the cache is older than an hour).

Check mode cannot see what an earlier task would install. On a fresh system it shows errors marked `...ignoring`
for units that do not exist yet (`pcscd.socket`, `bruno-bridge`, the backup timer, `go2rtc`, `bluetooth`), for the
go2rtc download into a folder not yet created, and for BlueZ's configuration and answers before BlueZ is installed;
the real run creates them first. Check mode does not build the bridge: it
says which commit a real run would build.

Variables are documented in `roles/<role>/defaults/main.yml`; shared ones in `group_vars/all.yml`. Override with
`-e name=value`. No secret is a variable: the tokens and the printer's values live only in the bridge's env file on
the server (below), so neither the repository nor the inventory holds one, and `ansible-vault` is not needed.

### First run on the server of 2026-12-16

That server has `base` and `nfc` applied, Node 24 installed by hand in `/opt/node`, and Tailscale logged in. Run the
roles in this order, each checked before the next:

1. `ansible-playbook site.yml --tags node`: Node.js from NodeSource replaces `/opt/node` (see the role below).
   `node --version` prints `v24.…` and `command -v node` prints `/usr/bin/node`.
2. `ansible-playbook site.yml --tags bridge`: the bridge runs with `MOCK_HARDWARE=true` and fresh tokens. Enter
   the printer's values (next section), then `sudo systemctl restart bruno-bridge`.
3. `ansible-playbook site.yml --tags tailscale_serve`: the bridge in the tailnet over HTTPS.
4. `ansible-playbook site.yml --tags backup,go2rtc`: the nightly backup and the camera, which takes the printer's
   values from the env file.
5. `ansible-playbook site.yml`: everything once more; expect `changed=0`.

## The bridge's env file

`/etc/bruno-bridge/bridge.env` (owner root, group `bruno`, mode 0640). The `bridge` role creates it once from the
release's `.env.example` with three random tokens (43 letters and digits each) and never overwrites it. It keeps
four lines in it: `HOST`, `PORT` and `DATA_DIR` (from `group_vars/all.yml`), because Tailscale Serve, the backup
and the unit's write permissions depend on them, and `PLUG_MQTT_URL` (`bridge_plug_mqtt_url`, default
`mqtt://127.0.0.1:1883`): the server's local MQTT broker, through which the MQTT bridge that owns the printer's smart
plug reports it and takes a switch (AP-44; bruno never connects to the plug itself, Home Assistant shares it). The
plug's other settings (`PLUG_EUR_PER_KWH`, a broker login) are the owner's, in the file. `PLUG_AUTO_OFF_MINUTES`
(the automatic off by idle time) stays unset on this server, and the role never writes it: the owner's decision of
2026-12-19 is a per-job "power off after the print" instead, set in the app and on the panel.
systemd reads the file (`EnvironmentFile=`): one `KEY=value` per
line, no `export`, no spaces around `=`; `#` starts a comment.

The owner enters, on the server:

```sh
sudo nano /etc/bruno-bridge/bridge.env
```

- `MOCK_HARDWARE=false`, and `PRINTER_HOST` (the printer's fixed IP address), `PRINTER_SERIAL`,
  `PRINTER_ACCESS_CODE` – from the printer's screen (main repository, `docs/SETUP.md`, section 2);
- `APP_ORIGINS`: the origin of the app, for example `https://<app-domain>`, and the bridge's own address in the
  tailnet, `https://<server>.<tailnet>.ts.net`, for the page in OrcaSlicer's Device tab (`/device`), comma-separated.

Then `sudo systemctl restart bruno-bridge`, and `ansible-playbook site.yml --tags go2rtc` so that the camera gets
the new address and access code. In OrcaSlicer, the bridge's printer preset takes `SLICER_TOKEN` as its API key and
`https://<server>.<tailnet>.ts.net/device?theme=dark` as its "Device UI" (`theme=light` for OrcaSlicer's light
theme: the page cannot see OrcaSlicer's theme and otherwise follows Windows; `&lang=en` or `&lang=de` sets the
language). Read a token for the app or the slicer with
`sudo grep ^ADMIN_TOKEN= /etc/bruno-bridge/bridge.env`; never paste it into a repository, an issue or a chat.

## Connect the bridge to the app

The bridge keeps a copy of the app's filament spools and creates and links spools there (`docs/ARCHITECTURE.md`,
"App access"). It needs two lines in `bridge.env`: `APP_URL`, the app's address, and `APP_API_TOKEN`, an API token
of an admin of the app. Without them the bridge runs as before, without app access. The token is a secret: it must
not appear on the screen, in the shell history, on a command line or in a repository, an issue or a chat.

1. In the app, signed in as an admin: **More > For scripts and AI agents**, create a token named for example
   `bridge`. The app shows it once; copy it to the clipboard and keep the page open until step 3 is done.
2. Bring the bridge's new version onto the server and install it (sections above): the bundle, then
   `ansible-playbook site.yml --tags bridge`. The new version has the helper `set-app-access.sh` beside this file.
3. On the server:

   ```sh
   cd ~/bruno-bridge/deploy/ansible
   sudo bash set-app-access.sh
   ```

   It asks for the app's address (`https://<app-domain>`, without a path) and then for the token, which it reads
   without showing it (paste it and press Enter; nothing appears). It checks the form of both (`https://`, no path;
   `pq_` and 43 characters) and changes nothing if one is wrong. It then replaces the two lines in
   `/etc/bruno-bridge/bridge.env` (adding them the first time; every other line stays, owner root, group
   `bruno`, mode 0640) and restarts `bruno-bridge`. The token never stands on a command line: `read -s` takes it,
   and bash's builtin `printf` writes it.
4. Check:

   ```sh
   journalctl -u bruno-bridge -n 30 --no-pager | grep -E 'Listening|spool|app'
   ```

   `"app_access":"app"` in the line `Listening` and a line `Spool copy refreshed from the app` with the number of
   spools mean it works. `Refreshing the spool copy from the app failed` names the reason in `failure`:
   `unauthorized` (the token is wrong or deleted: create a new one and repeat step 3), `forbidden` (the token's
   person is no admin), `network` or `timeout` (the server does not reach the app), `not_found` or
   `invalid_response` (`APP_URL` is not the app). With the kiosk set up, the same state comes without any token on
   the screen from the panel's proxy, which adds the panel token itself: `curl -s http://127.0.0.1:8788/api/app-access`.
5. Clear the clipboard (copy something else), and close the app's page with the token.

A new token later (the old one deleted in the app): step 3 again. To switch the access off, delete both lines with
`sudoedit /etc/bruno-bridge/bridge.env` and `sudo systemctl restart bruno-bridge`. `APP_SYNC_MINUTES` (default 10)
sets how often the copy is refreshed; it is no secret and can be set with `sudoedit` as well.

## What the roles change

### base

- Packages: `ca-certificates`, `curl`, `git`, `less`, `nano`, `pciutils`, `systemd-timesyncd`,
  `unattended-upgrades`, `usbutils`.
- `/etc/apt/apt.conf.d/20auto-upgrades`: daily package list update and unattended upgrades.
- `/etc/apt/apt.conf.d/52unattended-upgrades-local`: automatic reboot off (`base_unattended_reboot`).
- `/etc/systemd/journald.conf.d/50-bridge-limit.conf`: journal limited to `base_journal_max_use` (200M); restarts
  `systemd-journald`. This is the log rotation of the bridge, go2rtc and the backup, which all log to the journal.
- Service `systemd-timesyncd`: enabled and started.

Not done on purpose: SSH hardening, users, firewall, locale, timezone. The installer and the owner set those.

### nfc

- Packages: `pcscd`, `libacsccid1`, `pcsc-tools`, `polkitd`.
- Unit `pcscd.socket`: enabled and started (pcscd then starts on demand).
- System group `pcsc-access` (`nfc_access_group`).
- `/etc/polkit-1/rules.d/49-pcsc-access.rules`: members of that group may use pcscd and cards
  (`org.debian.pcsc-lite.access_pcsc`, `org.debian.pcsc-lite.access_card`), also from a systemd service or SSH.
- Members of the group: only the logins in `nfc_access_users` (default none). A login that does not exist stops
  the play with a message. The service account is added by the `bridge` role.

To undo by hand: remove the files above, `systemctl disable --now pcscd.socket`, `groupdel pcsc-access`, and
`apt remove` the packages if wanted.

### node

Decision B10: Node.js from NodeSource's package source for one LTS line (`node_major`, 24).

- `/etc/apt/keyrings/nodesource.asc`: NodeSource's signing key, kept in this repository
  (`roles/node/files/`, fingerprint in `defaults/main.yml`) – never downloaded at run time.
- `/etc/apt/sources.list.d/nodesource.sources`: `https://deb.nodesource.com/node_24.x`, suite `nodistro`.
- `/etc/apt/preferences.d/nodesource`: `nodejs` from NodeSource with priority 600, never Debian's Node 20.
- `/etc/apt/apt.conf.d/52unattended-upgrades-nodesource`: unattended-upgrades also installs new 24.x releases
  (`node_unattended_upgrades`). A running bridge keeps the old version until its next restart; nothing restarts it
  automatically, because a restart during a print locks the queue until the plate is confirmed.
- Package `nodejs` (with npm), checked to be of the configured line.
- The Node.js installed by hand for the spikes (`node_remove_manual_install`, on by default): links in
  `/usr/local/bin` (`node`, `npm`, `npx`, `corepack`) are removed only if they point into `/opt/node`, and
  `/opt/node` only if it holds `bin/node` and `include/node/node.h`, as the nodejs.org archive does. Globally
  installed npm packages in `/opt/node` go with it. By hand instead: `-e node_remove_manual_install=false`, then
  `sudo rm /usr/local/bin/{node,npm,npx,corepack}` (only the links into `/opt/node`) and `sudo rm -r /opt/node`.

To undo: remove the four files above, `apt remove nodejs`.

### bridge

Decision B11: the bridge is built on the server from the checkout the playbook runs from.

- Accounts: `bruno` (the service; no login, home is the data folder) and `bruno-build` (runs `npm ci` and the
  build, home `/var/cache/bruno-build` with the npm cache), both system accounts. `bruno` joins `pcsc-access` if
  the group exists.
- Packages: `acl`, `git`, `tar`, and for the native part of the NFC library (`nfc-pcsc` → `@pokusew/pcsclite`,
  compiled by node-gyp during `npm ci`) `build-essential`, `python3`, `libpcsclite-dev` (`bridge_build_packages`).
  node-gyp fetches the headers of the running Node.js from nodejs.org on the first build, as `npm ci` fetches the
  packages.
- `/var/lib/bruno-bridge` (`bruno`, 0750): the data folder with `bridge.sqlite` and `hms-catalogue.json`
  (root:`bruno`, 0640), the texts of the printer's HMS and error codes (AP-43). Bambu Lab's texts may not be
  committed, so every run fetches them with the release's `scripts/fetch-hms-catalogue.mjs` as `bruno-build` (from
  GitHub: ha-bambulab's copy at a pinned commit) and copies the file in; the same commit gives the same file, so the
  bridge restarts only when the texts change. A failed fetch keeps the file there was and only says so;
  `-e bridge_hms_texts=false` fetches nothing (the bridge then shows the codes alone).
- `/etc/bruno-bridge/` (root:`bruno`, 0750) with `bridge.env` (above). The role never writes `APP_URL` or
  `APP_API_TOKEN`; `set-app-access.sh` does, by hand on the server ("Connect the bridge to the app").
- `/opt/bruno-bridge/releases/<commit>/`: the version `bridge_version` (default `HEAD`, the commit of the checkout;
  a tag or commit works as well), exported with `git archive`, then `npm ci`, `npm run build` and
  `npm prune --omit=dev` as `bruno-build` (TypeScript is a development dependency, so the build needs the full
  install), then handed to root. `nfc-pcsc` is an optional dependency, so a failed native build would not stop
  `npm ci`; the play checks that it loads and stops otherwise (`bridge_nfc_required`, default `true`;
  `-e bridge_nfc_required=false` installs a bridge that reports the reader as unavailable). A file
  `.release-complete` marks a finished build; a commit that has one is not built again.
  `/opt/bruno-bridge/current` links the running release. The newest `bridge_keep_releases` (3) releases besides
  the current one stay, older ones are removed.
- `/etc/systemd/system/bruno-bridge.service`, enabled and started: `node --enable-source-maps dist/index.js` as
  `bruno`, on `127.0.0.1:8787` only. It restarts after any exit (2 s, growing to 60 s, never giving up). Limits
  and hardening: `MemoryMax=512M`, `NoNewPrivileges`, `ProtectSystem=strict` with `ReadWritePaths` for the data
  folder only, `PrivateTmp`, `PrivateDevices`, `ProtectHome`, no capabilities, a system call filter
  (`systemd-analyze security bruno-bridge`: 1.4, "OK"). `MemoryDenyWriteExecute` is off: V8 needs it off.
- Logs: JSON lines on stdout into the journal (`journalctl -u bruno-bridge`), size limit from `base`.

The play waits until the bridge listens; if it does not, a value in the env file is missing or wrong and
`journalctl -u bruno-bridge` names it.

**Update:** bring a new bundle over and reset the checkout (above), then `ansible-playbook site.yml --tags bridge`.
**Back to an earlier version:** `ansible-playbook site.yml --tags bridge -e bridge_version=<commit or tag>`; a
release that is still there is only linked, not built again. A newer version may have migrated the database, and
the bridge refuses to start on a database from a newer version: then restore the backup taken before the update.

To undo: `systemctl disable --now bruno-bridge`, remove the unit, `/opt/bruno-bridge`, `/etc/bruno-bridge`, the
two accounts, and `/var/lib/bruno-bridge` only if the data may go; `apt remove` the build packages if wanted.

### bluetooth

Work package AP-44 (the smart plug): BlueZ for the server's own Bluetooth controller, so that the plug's spike
(spike F in `spikes/README.md`) and later the bridge reach the Voltcraft SEM6000. The plug needs no pairing: it signs
in with its PIN over GATT. After `bridge` in `site.yml`, because it adds the bridge's service account to its group.

- Packages, without recommendations: `bluez`, and `firmware-iwlwifi` (`bluetooth_firmware_packages`), which in
  Debian 13 carries the firmware of the Intel controller `8087:0026` (`intel/ibt-0040-4150.sfi`; non-free-firmware,
  already installed by the Debian installer for the Wi-Fi).
- Service `bluetooth`: enabled and started.
- Group `bluetooth` (Debian's package creates it; ensured here). Members: the bridge's service account when it
  exists, and the logins in `bluetooth_access_users` (default none; a login that does not exist stops the play). The
  running bridge gets the group with its next restart; the role does not restart it (the bridge does not use
  Bluetooth yet, and a restart during a print locks the queue).
- `/etc/dbus-1/system.d/bruno-bluetooth.conf` (`bluetooth_restrict_dbus`, on): Debian 13 lets **every** local
  account call bluetoothd over D-Bus (`<allow send_destination="org.bluez"/>` in the default context of
  `/usr/share/dbus-1/system.d/bluetooth.conf` of `bluez` 5.82), the kiosk's Chromium included. This file is read
  after Debian's and narrows that to root and the group `bluetooth`; replies and signals are not affected. bluetoothd
  asks polkit nothing, so no polkit rule is needed. The file is parsed as XML before it is installed, and D-Bus
  reloads. `-e bluetooth_restrict_dbus=false` removes it and leaves Debian's policy.
- `/etc/bluetooth/main.conf` stays as Debian ships it: it is a conffile, and an edited one would make
  unattended-upgrades hold back BlueZ updates. The role relies on BlueZ 5.82's defaults and stops with a message when
  the file overrides one of them: `AutoEnable=true` (the controller is switched on at every start of bluetoothd),
  `AlwaysPairable=false` (pairing is refused while no agent is registered; none runs on the server),
  `DiscoverableTimeout=180` (a discoverable mode ends after 3 minutes).
- rfkill: a soft block of the Bluetooth radio is lifted (`/sys/class/rfkill/*/soft`, no `rfkill` package needed);
  `systemd-rfkill` saves the state on every change and restores it at boot. A hard block stops the play.
- The controller `hci0` (`bluetooth_adapter`): the play stops when the kernel has none (`/sys/class/bluetooth`);
  otherwise it waits up to `bluetooth_adapter_wait_seconds` (15) for BlueZ, switches the controller on, makes it not
  discoverable and not pairable if needed, and checks the result. It asks BlueZ with `busctl` (systemd), which,
  unlike `bluetoothctl`, registers no pairing agent and prints no address. The last task says
  `Bluetooth controller hci0: on, not discoverable, not pairable.`

Check on the server:

```sh
busctl get-property org.bluez /org/bluez/hci0 org.bluez.Adapter1 Powered Discoverable Pairable
# b true
# b false
# b false
id bruno   # the groups include bluetooth
```

`bluetoothctl show` tells more, but prints the controller's address and the host name: never paste its output
unedited (main repository, `docs/HARDWARE.md`, "Recording the hardware").

To undo: remove `/etc/dbus-1/system.d/bruno-bluetooth.conf` and `sudo systemctl reload dbus`;
`sudo gpasswd -d bruno bluetooth` (and each listed login); `sudo systemctl disable --now bluetooth`; `apt remove bluez`
if wanted (`firmware-iwlwifi` stays: the Wi-Fi needs it).

### tailscale_serve

- Checks that Tailscale runs, is logged in and may use HTTPS certificates (MagicDNS and HTTPS in the admin
  console); it neither installs Tailscale nor logs in, and needs no auth key (main repository, `docs/SETUP.md`,
  section 8).
- Runs `tailscale serve --bg --https=443 http://127.0.0.1:8787` unless the root path on port 443 already points
  there, and prints the address: `https://<server>.<tailnet>.ts.net/`. tailscaled keeps the configuration across
  restarts. Only devices in the tailnet reach it; nothing is opened to the internet (no Funnel).

Kept small on purpose (decision E3 of the main repository): another reverse proxy with its own certificate can take
its place without a change to the bridge. To undo: `sudo tailscale serve --https=443 off`.

### backup

- Packages: `sqlite3`, `gzip`.
- `/var/backups/bruno-bridge` (`bruno`, 0750).
- `/usr/local/libexec/bruno-bridge-backup`: SQLite's online backup of `bridge.sqlite` (consistent while the bridge
  writes), `PRAGMA integrity_check` on the copy, gzip, then all but the newest `backup_keep` (14) copies deleted.
  Named `bridge-<UTC time>.sqlite.gz`.
- `bruno-bridge-backup.service` (as `bruno`, no network, read-only except the data and backup folders) and
  `bruno-bridge-backup.timer`: nightly at 03:30 with up to 15 minutes' random delay; a run missed while the server
  was off follows at the next start.

**Local only.** A copy off the server (another disk, another machine) is not part of this role; the copies are lost
with the server's disk. Only the database is copied, not the uploaded files that will come later.

Run one now: `sudo systemctl start bruno-bridge-backup`, then `journalctl -u bruno-bridge-backup`.
Restore:

```sh
sudo systemctl stop bruno-bridge
sudo rm -f /var/lib/bruno-bridge/bridge.sqlite-wal /var/lib/bruno-bridge/bridge.sqlite-shm
sudo sh -c 'gunzip -c /var/backups/bruno-bridge/bridge-<time>.sqlite.gz > /var/lib/bruno-bridge/bridge.sqlite'
sudo chown bruno:bruno /var/lib/bruno-bridge/bridge.sqlite
sudo systemctl start bruno-bridge
```

### go2rtc

Step 1.12: go2rtc passes the printer's camera through without transcoding.

- Account `go2rtc` (system, no login).
- `/usr/local/lib/go2rtc/go2rtc-1.10.0`: the release binary `go2rtc_linux_amd64`, checked against the SHA-256 in
  `defaults/main.yml` (the digest GitHub lists for the asset). A new version: change `go2rtc_version` and
  `go2rtc_sha256` together.
- `/etc/go2rtc/go2rtc.yaml` (root:`go2rtc`, 0640), without secrets: the API and web page on `127.0.0.1:1984` (they
  have no authentication), the RTSP re-stream on `127.0.0.1:8554`, WebRTC on port 8555 TCP and UDP on all
  interfaces (home network and tailnet), no public STUN servers, HomeKit's SRTP off. The stream `printer` is
  `rtspx://bblp:${PRINTER_ACCESS_CODE}@${PRINTER_HOST}:322/streaming/live/1`; while the two values are empty the
  file has no stream and the play says so.
- `/etc/go2rtc/credentials/PRINTER_HOST` and `PRINTER_ACCESS_CODE` (root, 0600): copied from the bridge's env file
  at every run, so the owner enters them in one place. systemd hands them to go2rtc as credentials
  (`LoadCredential=`), and go2rtc fills in `${…}` from them; it masks both values in its logs and API answers.
- `/etc/systemd/system/go2rtc.service`, enabled and started, with the bridge's hardening (no write access at all;
  `systemd-analyze security go2rtc`: 1.4). `MemoryDenyWriteExecute` is off: the release binary is packed with UPX
  and dies with it at once.

Never publish port 1984, and never put it behind Tailscale Serve. How the app reaches the camera:
`docs/ARCHITECTURE.md`, "Camera".

Check on the server: `curl -s http://127.0.0.1:1984/api/streams` lists `printer`. To see the picture from the
development machine without opening the API: `ssh -L 1984:127.0.0.1:1984 <user>@<server>`, then open
`http://localhost:1984/stream.html?src=printer` there; the video comes over WebRTC on port 8555 of the server.
The printer needs "LAN Only Liveview"; it allows one camera connection, which go2rtc holds.

To undo: `systemctl disable --now go2rtc`, remove the unit, `/etc/go2rtc`, `/usr/local/lib/go2rtc` and the account.

### kiosk

The touch display on the server: `cage` (a Wayland compositor for one full-screen program) runs Chromium on tty1, and
Chromium shows the bridge's touch-panel page (`/panel`, AP-45) through a small loopback proxy that holds the panel
token. Set up by hand on 2026-12-17, then turned into this role; findings about the display: `../docs/HARDWARE.md` in
the main repository.

- Packages, without recommendations: `cage`, `chromium`, `ddcutil`, `evtest`, `wlr-randr`, `fonts-dejavu-core`.
- Account `kiosk` (system, no login, home `/var/lib/kiosk` with Chromium's profile), in the groups `video`, `render`,
  `input` and `i2c` (created as a system group by this role).
- `/etc/modules-load.d/i2c-dev.conf` and `/etc/udev/rules.d/60-bruno-kiosk-i2c.rules`: loads `i2c-dev` at boot and
  grants the `i2c` group `0660` access to `/dev/i2c-*`, so the unprivileged display-idle daemon can set display
  brightness over DDC/CI without root.
- `/etc/bruno-kiosk/panel-token` (root, 0600): `PANEL_TOKEN` copied from the bridge's env file at every run, so the
  role needs the `bridge` role first and a new token in the env file reaches the proxy with the next run of
  `--tags kiosk`. Nothing but the proxy ever gets it.
- `/opt/bruno-kiosk/proxy.mjs` and `bruno-kiosk-proxy.service` (`DynamicUser`, hardened): Node (the `node` role)
  listens on `127.0.0.1:8788` (`kiosk_proxy_port`) and forwards to the bridge (`bridge_host:bridge_port`). It adds
  `X-API-Key: <panel token>` to requests to `/api/*` (removing a key or `Authorization` header of the browser's),
  forwards WebSocket upgrades without a key (the page uses tickets), and rewrites `Origin` and `Host` to the
  bridge's own loopback address, which the bridge's origin guard accepts. The page never holds the token.
- `/opt/bruno-kiosk/session.sh`: runs in cage, sets the first output to `kiosk_output_scale` (`wlr-randr --scale`,
  1), writes `kiosk_scale` as Chromium's default page zoom into the kiosk profile, then starts Chromium
  with `--kiosk` and the page `kiosk_url` (`http://127.0.0.1:8788/panel?lang=de&dim=30&off=0` in `wlr-randr` mode,
  or `&off=60` in `ddc-dpms`/`ddc-zero` modes).
- `/opt/bruno-kiosk/display-idle.mjs`, `display-idle-lib.mjs` and `bruno-kiosk-idle.service` (as `kiosk`, groups
  `input` and `i2c`, hardened, loopback-only network): watches the Waveshare touchscreen (`/dev/input/event*`,
  matched by name in `/proc/bus/input/devices`) and printer reachability over the kiosk proxy's live WebSocket.
  After `kiosk_idle_dim_seconds` (`30` s) without touch, dims via `ddcutil` to `kiosk_brightness_dim` (`24`, ~30 %
  of `kiosk_brightness_active` `80`). After another `kiosk_idle_off_seconds` (`60` s, 90 s total):
  - While the printer is reachable (on): enters `standby` — dims to `kiosk_brightness_standby` (`10`, ~10 %) and
    shows the standby image served by `proxy.mjs` at `/kiosk/standby` (`/etc/bruno-kiosk/standby.jpg`, installed
    from the role's `files/standby.jpg`; `-e kiosk_standby_image=/path/on/server` installs another one).
  - While the printer is off/unreachable: turns off via `kiosk_off_mode: wlr-randr` (lowers brightness to 0,
    disables the Wayland HDMI output so the Waveshare scaler does not wake back up on active HDMI sync, and sends
    VCP `0xD6` standby; alternatives `ddc-dpms` and `ddc-zero`).
  Switching the printer off during `standby` or on during `off` transitions immediately. After
  `kiosk_idle_standby_max_seconds` (`3600`, 1 h; `0` = no limit) in `standby` the display turns off the same way
  even while the printer is reachable (backlight, image retention); from there only a touch or a wake event
  (below) wakes it, a printer that comes and goes keeps it off. The daemon also checks the output scale (`wlr-randr`) every 15 s and on every
  wake and restores `kiosk_output_scale` when cage recreated the output after an HDMI hotplug (it logs each
  correction; a disabled output is left alone). **An `off` display stays off:** a restart of `bruno-kiosk` (a deploy)
  or an HDMI hotplug brings cage's output back enabled, and the display lit up while the daemon still counted it as
  off (found 2026-12-19: off at the standby limit, lit again by a deploy minutes later, dark only after a touch). So
  while it holds the display `off` the daemon checks `wlr-randr` every 15 s too and runs the off sequence once more
  when the output is enabled again, logging `output came back while off – switched off again (cage restarted)` (or
  the hotplug case; once per occurrence, at most every 10 minutes while it keeps coming back); a touch or a wake
  always wins over it. What darkens the Waveshare is the lost HDMI signal: it ignores VCP `0xD6 = 4` (reads back
  `On`); a DDC step of the off sequence that fails is logged once at warn. `proxy.mjs` pushes state
  updates over SSE (`/kiosk/events`) from `/run/bruno-kiosk-idle/state.json` so `/panel` hides its DOM and pauses
  queue polling and CSS animations while sleeping. Any touch wakes immediately back to active brightness.
  **Wake on events** (`kiosk_wake_on_events`, on by default): when something needs a person at the machine, the
  daemon wakes the display the way a touch does, from every state (also `off`, also after the standby limit), and
  the idle timers then run as usual. The events, each with its switch (all `true`): a print that turns `finished`
  (`kiosk_wake_on_print_finished`) or `failed` (`kiosk_wake_on_print_failed`), so the plate gets cleared, or
  `paused` (`kiosk_wake_on_print_paused`: filament change, plate warning, HMS pause), all from the live WebSocket's
  snapshots; a tag a person placed on the NFC reader (`kiosk_wake_on_nfc_tag`, its `nfc` messages with
  `already_on_reader` and `back_on_reader` both `false`: a tag that lay there when the reader came up or one the
  reader lost for a moment wakes nothing); a new job in the queue
  (`kiosk_wake_on_new_job`: the WebSocket says nothing about the queue, so the daemon asks `GET /api/queue` through
  the proxy every `kiosk_wake_queue_poll_seconds`, `15`, at least `10` – `/panel`'s own rate – and only while the
  printer is reachable). Transitions only, never levels: the daemon compares with the last printer state it knew
  and the highest job id it saw; a state that stays (still paused, still finished) does not keep the display on,
  the first snapshot after the daemon starts is only a baseline, and a printer blip or a reconnect of the WebSocket
  that brings back the same state wakes nothing (a print that ended during such a gap wakes once). A print event
  proves the printer reachable; an NFC tag means someone stands at the panel, so it wakes the display even while
  the printer is off (then dimmed and `off` again, no standby image); the queue is not asked while the printer is
  off, and a job that came meanwhile wakes the display at the first check after the printer is back. **One wake per
  kind in 10 minutes:** an event of a kind that woke the display less long ago neither wakes it nor restarts its dim
  timer, so a flapping printer state, a queue that keeps growing or a flaky source cannot keep the display on. **An
  event never clears the standby limit:** it counts from the first standby after the last touch (or after the
  printer came back), so events never extend the standby image, and after the limit an event wakes the display, it
  dims and goes `off` again; only a touch clears the limit. Each wake logs one line
  (`wake on <event> (display was <state>)`). **What `/panel` hears:** a step down (`dimmed`, `standby`, `off`) at
  once, so the page covers itself before the display goes dark; a wake out of `standby` or `off` (by an event or a
  touch), and `off` → `standby`, only once the daemon's call to switch the display has ended – out of `off` another
  `kiosk_hdmi_settle_ms` (`1500`) later, because `wlr-randr --on` returns before the HDMI sync – also when the call
  failed, so a broken I²C bus never keeps the page black. Until then the page stays black or behind its standby
  shield, so a touch on a display that is still dark only wakes it. When the page comes out of `standby` or `off`
  without a touch on its own shield, it swallows taps for 1.5 s (`SELF_WAKE_ABSORB_MS` in `public/panel/`) instead of
  0.32 s: a finger on its way to wake the display only wakes it. **At night** nothing else is different: each event
  wakes the display fully for 90 s (30 s bright, 60 s dimmed). Whether print and queue events should not wake it
  at night is the owner's open question; nothing is built for it.
- `/etc/chromium/policies/managed/bruno-kiosk.json`: no translation offer (Chromium offered to translate the
  German page), no password manager, no address autofill.
- `/etc/pam.d/bruno-kiosk` and `bruno-kiosk.service`, enabled and started: a login session of `kiosk` on tty1
  (`PAMName`, systemd-logind) that runs `cage -d -s -- session.sh` and restarts after any exit (3 s). It
  conflicts with `getty@tty1`, which the role disables; the default boot target is `graphical.target`.

Variables (`roles/kiosk/defaults/main.yml`): `kiosk_scale` (1.5), `kiosk_output_scale` (1), `kiosk_url`, `kiosk_proxy_port` (8788),
`kiosk_idle_dim_seconds` (30), `kiosk_idle_off_seconds` (60), `kiosk_idle_standby_max_seconds` (3600),
`kiosk_brightness_active` (80),
`kiosk_brightness_dim` (24), `kiosk_brightness_standby` (10), `kiosk_off_mode` (`wlr-randr`),
`kiosk_standby_image`, `kiosk_idle_input_match` (`Waveshare`), `kiosk_wake_on_events`,
`kiosk_wake_on_print_finished`, `kiosk_wake_on_print_failed`, `kiosk_wake_on_print_paused`, `kiosk_wake_on_nfc_tag`,
`kiosk_wake_on_new_job` (all `true`), `kiosk_wake_queue_poll_seconds` (15), `kiosk_hdmi_settle_ms` (1500), `kiosk_user`,
`kiosk_chromium_policies`, `kiosk_packages` and the paths. **The scale:** the 1280x800 panel at 1.5 gives
about 853x533 CSS pixels ("like a tablet"). Change it with `ansible-playbook site.yml --tags kiosk -e kiosk_scale=1.25`
(or in the defaults), which restarts Chromium. It is Chromium's page zoom, which `session.sh` writes into the kiosk
profile before every start; the output of cage stays at `kiosk_output_scale` 1. An output scale of 1.5 made the text
blurry (cage 0.2 has no fractional-scale protocol, so Chromium rendered at 2 and cage scaled the picture down), and
Chromium's `--force-device-scale-factor` is wrong under cage (the page fills a quarter of the screen). The language is set in
`kiosk_url` (`lang=de` or `lang=en`; the touch panel is always dark per `docs/DESIGN.md`).

**Get the console back** (there is no keyboard shortcut on the display; do it over SSH):

```sh
sudo systemctl disable --now bruno-kiosk
sudo systemctl enable --now getty@tty1
```

Run `ansible-playbook site.yml --tags kiosk` later to put the kiosk back. `journalctl -u bruno-kiosk` (cage and
Chromium), `journalctl -u bruno-kiosk-proxy` and `journalctl -u bruno-kiosk-idle` tell what went wrong; the proxy
logs error codes only. To look at the touch input: `sudo evtest`; the brightness: `sudo ddcutil getvcp 10` (VCP 0x10,
0 to 100). Tested on the Waveshare 8DP-CAPLCD on 2026-12-17: `ddc-dpms` alone wakes the backlight back up after ~1 s
while HDMI stays active, so `kiosk_off_mode` defaults to `wlr-randr`.

To undo: disable and stop the three units, remove the files above (including `/etc/udev/rules.d/60-bruno-kiosk-i2c.rules`), `userdel kiosk`, `systemctl enable getty@tty1`.

## If the reader is not detected

```sh
pcsc_scan
lsusb
journalctl -u pcscd
lsmod | grep -i nfc
```

The role neither blacklists kernel modules nor changes libccid; the hardware test decides what is needed.

## Tested

On the server (Debian 13, kernel 6.12, the reader attached), 2026-12-16, roles `base` and `nfc`: check mode
`failed=0` with two expected "ignoring" lines, the real run `failed=0`, a second run `changed=0`. With the role
`nfc` applied, pcscd found the reader with the ACS driver (spike C in `spikes/README.md`).

On the server (Debian 13, Wi-Fi, Secure Boot, ansible-core 2.19.11 run locally on the server), 2026-12-17, roles
`node`, `bridge`, `tailscale_serve`, `backup` and `go2rtc`: the checkout was brought to `main` as a git bundle. The
whole playbook in check mode: `failed=0` with 6 expected "ignoring" lines. `--tags node`: source, key, pin and the
unattended-upgrades rule installed, Node 24.24.0 (`24.24.0-1nodesource1`) at `/usr/bin/node`, the hand-installed
links and `/opt/node` removed by the role. `--tags bridge`: built and started, first with `MOCK_HARDWARE=true`; then
the printer's values went into `bridge.env` (owner root, group `bonzai`, 0640) with `MOCK_HARDWARE=false`, and after
a restart the journal showed "Printer connected" at attempt 1 and `/api/printer` answered with `source` printer,
reachable, the firmware, the door and the AMS. `--tags tailscale_serve`: `tailscale serve status` shows the
`ts.net` name (tailnet only) proxying `/` to `http://127.0.0.1:8787`; over HTTPS from the development machine
`/api/health` without a token answered 401 and `/api/printer` with the admin token the live printer state.
`--tags backup,go2rtc`: the timer and go2rtc active; a backup started by hand wrote `bridge-<time>.sqlite.gz` into
`/var/backups/bonzai-bridge`; go2rtc's `/api/streams` listed the stream `printer` with the credentials hidden, and
8 s of `stream.mp4` gave about 1.8 MB. The whole playbook afterwards, twice: `changed=0`, `failed=0`. Not tried:
the camera through the bridge (the relay route is the to-do `camera-relay-route`), a reboot with the new services
(they are enabled) and restoring a backup.

Roles `node`, `bridge`, `tailscale_serve`, `backup` and `go2rtc`, 2026-12-17, in a
Debian 13 container with systemd (ansible-core 2.19.11 as in Debian 13), on top of `base` and `nfc` and a mock of
the hand-installed Node in `/opt/node`. Check mode `failed=0`; the real run `failed=0`; the bridge answered
`/api/health` with the generated admin token; a backup was written and checked; a second run on the same commit
`changed=0` apart from `systemd-timesyncd`, which systemd does not start in a container; a new commit was built as
a new release, and an earlier one was linked again without a build. `tailscale_serve` ran against a stand-in for
the `tailscale` command (not logged in, first run, second run, a changed target). systemd credentials do not work in
that container, so go2rtc reading them was tried separately with a transient unit on a Debian 13 with systemd 257:
it connected to the address from the credential, over TLS. `ansible-playbook --syntax-check` and `ansible-lint`
(26.11, production profile) pass. Not tried: a real Tailscale, the printer's camera through the role, Secure Boot
and Wi-Fi of the real server.

Role `kiosk`, 2026-12-17: the setup was made by hand on the server first (display, touch, scale and the proxy tried
at the screen; findings in the main repository, `docs/HARDWARE.md`). On the development machine (ansible-core 2.22,
in WSL): `ansible-playbook --syntax-check`, `yamllint` and `ansible-lint` (production profile) pass; the templates
render as intended (Chromium policy file and `session.sh` checked with `sh -n`), and `proxy.mjs` was run against a
stand-in for the bridge (key added and the browser's key and `Authorization` removed on `/api/*`, none elsewhere,
`Origin` and `Host` rewritten, a WebSocket with a ticket relayed in both directions, a refused handshake passed on
with its status). Not yet run on the server: `--tags kiosk --check --diff` against the hand-made setup, then a real
run (it must report only the differences explained there) and a reboot into the kiosk. *Later:* the role runs on the server since
2026-12-17 (PR #46 checked there live on the display); the scale fix of PR #52 was tried by hand on the display
first (2026-12-18).

Role `bluetooth`, 2026-12-18, not yet run on the server. On the development machine (ansible-core 2.19.15 in a
throw-away venv in WSL): `ansible-playbook --syntax-check`, `yamllint` (line length 120, as the other roles) and
`ansible-lint` 26.11.1 (production profile) pass for the role; `ansible-lint` on all of `site.yml` reports one line
of 172 characters in `roles/kiosk/defaults/main.yml`, which this role does not touch. In a Debian 13 container with
systemd (ansible-core 2.19 from Debian, non-free-firmware in the sources, no Bluetooth controller): `bluez` 5.82 and
`firmware-iwlwifi` installed, the service enabled, the group with the listed login and `bruno`, the D-Bus policy
validated and installed, Debian's own `main.conf` accepted by the check, the rfkill look-up run by `dash`; then the
play stopped as intended at "the kernel shows no Bluetooth controller". A second run changed only the service start,
which systemd skips without a controller (`ConditionPathIsDirectory=/sys/class/bluetooth`); a login that does not
exist stopped the play with its message; `-e bluetooth_restrict_dbus=false` removed the policy. The policy itself was
tried with a private `dbus-daemon` (1.14) that loaded Debian 13's `bluetooth.conf` and then this file, and a
stand-in owning `org.bluez`: without this file a call to `org.bluez` passed (Debian's default), with it a member of
the named group passed and anyone else got `AccessDenied`. Not tried: the controller part (power, discoverable,
pairable over `busctl`) and a reboot – on the server.

Checked on the development machine (2026-12-14), roles `base` and `nfc`: `ansible-playbook --syntax-check`,
`yamllint` and `ansible-lint` pass. Checked in the Debian 13 sources: `pcscd` depends on `polkitd`; its policy
admits active local sessions only, so the rule is needed for a service and for SSH; `polkitd` creates
`/etc/polkit-1/rules.d`; `libacsccid1` is a driver package in its own right (it provides `pcsc-ifd-handler`).
