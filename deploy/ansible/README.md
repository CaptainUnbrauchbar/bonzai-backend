# Server provisioning (Ansible)

Sets up the home server at the printer: a Debian 13 "trixie" amd64 machine without desktop. The playbook runs
**on the server itself** against localhost (`ansible_connection=local`); the Windows development machine cannot be
an Ansible control node. Services are plain systemd services, no containers.

Roles today: `base` and `nfc`. More (Node.js, the bridge, go2rtc, Tailscale, kiosk, backup) will be added as
further folders under `roles/` and entries in `site.yml`.

## Run it

On a fresh Debian 13:

```sh
sudo apt install git ansible-core
git clone <url of this repository>
cd <repository>/deploy/ansible
```

`ansible-core` is enough: the roles use built-in modules only. The answer file for the Debian installer in the main
repository installs both packages already.

Look first, change nothing:

```sh
ansible-playbook site.yml --check --diff
```

On a fresh system, check mode cannot see what an earlier task would install: the task that starts
`pcscd.socket` then shows an error marked `...ignoring`. That is expected; the real run installs the package first.

Full run, then a single role by its tag:

```sh
ansible-playbook site.yml
ansible-playbook site.yml --tags base
ansible-playbook site.yml --tags nfc
```

The play uses `become: true`; run it as a user with sudo rights and add `--ask-become-pass` if sudo asks for a
password. A second run must report `changed=0` (exception: the apt cache refresh counts as a change when the cache
is older than `*_apt_cache_valid_time`, one hour by default).

Variables are documented in `roles/<role>/defaults/main.yml`; shared ones in `group_vars/all.yml`. Override with
`-e name=value`, for example `-e '{"nfc_access_users": ["mylogin"]}'`.

## What the roles change

### base

- Packages: `ca-certificates`, `curl`, `git`, `less`, `nano`, `pciutils`, `systemd-timesyncd`,
  `unattended-upgrades`, `usbutils`.
- `/etc/apt/apt.conf.d/20auto-upgrades`: daily package list update and unattended upgrades.
- `/etc/apt/apt.conf.d/52unattended-upgrades-local`: automatic reboot off (`base_unattended_reboot`).
- `/etc/systemd/journald.conf.d/50-bridge-limit.conf`: journal limited to `base_journal_max_use` (200M); restarts
  `systemd-journald`.
- Service `systemd-timesyncd`: enabled and started.

Not done on purpose: SSH hardening, users, firewall, locale, timezone. The installer and the owner set those.

### nfc

- Packages: `pcscd`, `libacsccid1`, `pcsc-tools`, `polkitd`.
- Unit `pcscd.socket`: enabled and started (pcscd then starts on demand).
- System group `pcsc-access` (`nfc_access_group`).
- `/etc/polkit-1/rules.d/49-pcsc-access.rules`: members of that group may use pcscd and cards
  (`org.debian.pcsc-lite.access_pcsc`, `org.debian.pcsc-lite.access_card`), also from a systemd service or SSH.
- Members of the group: only the logins in `nfc_access_users` (default none). A login that does not exist stops
  the play with a message. The service account `bridge_user` (`bonzai`) is not added here and need not exist.

To undo by hand: remove the files above, `systemctl disable --now pcscd.socket`, `groupdel pcsc-access`, and
`apt remove` the packages if wanted.

## If the reader is not detected

```sh
pcsc_scan
lsusb
journalctl -u pcscd
lsmod | grep -i nfc
```

The role neither blacklists kernel modules nor changes libccid; the hardware test decides what is needed.

## Not tested yet

The playbook has never run: not on Debian 13, not with the reader attached.

Checked on the development machine (2026-12-14): `ansible-playbook --syntax-check`, `yamllint` and `ansible-lint`
pass, with ansible-core 2.22 – newer than the 2.19 of Debian 13. Checked in the Debian 13 sources: `pcscd` depends
on `polkitd`; its policy admits active local sessions only, so the rule is needed for a service and for SSH;
`polkitd` creates `/etc/polkit-1/rules.d`; `libacsccid1` is a driver package in its own right (it provides
`pcsc-ifd-handler`).

Still to be seen on the server: that the package set installs as written, that the polkit rule takes effect for
a member of the group, how the user task behaves under `--check` before the group exists, and that a second run
reports `changed=0`.
