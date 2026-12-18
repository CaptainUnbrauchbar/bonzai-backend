#!/usr/bin/env bash
# Enters the app's address and an admin API token of the app into the bridge's env file and restarts the bridge
# (README.md, "Connect the bridge to the app"). Run on the server: sudo bash set-app-access.sh
#
# The token is read with `read -s`: it is neither shown on the screen nor written to the shell history, and it
# never stands on a command line (printf is a builtin of bash, so no process gets it as an argument). The env file
# is replaced in one step by a copy with the same owner and mode; every other line stays as it is.
set -euo pipefail

ENV_FILE="${1:-/etc/bonzai-bridge/bridge.env}"
SERVICE=bonzai-bridge
GROUP=bonzai

if [ "$(id -u)" -ne 0 ]; then
  echo 'Run it with sudo: sudo bash set-app-access.sh' >&2
  exit 1
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "$ENV_FILE does not exist. Run the playbook first (ansible-playbook site.yml --tags bridge)." >&2
  exit 1
fi

read -r -p 'Address of the app (https://..., without a path): ' url
url="${url%/}"
# A host name and an optional port only: no user, query, quotes, `$` or backslash, which the bridge would refuse at
# its start or systemd would read differently in the env file.
if [[ ! "$url" =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$ ]]; then
  echo 'That is not an address such as https://app.example (https, no path). Nothing was changed.' >&2
  exit 1
fi

read -r -s -p 'API token of the app (pq_..., the input is not shown): ' token
echo
if [[ ! "$token" =~ ^pq_[A-Za-z0-9_-]{43}$ ]]; then
  unset token
  echo 'That is not an API token of the app (pq_ and 43 characters). Nothing was changed.' >&2
  exit 1
fi

tmp="$(mktemp "$ENV_FILE.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
# grep ends with 1 when no line is left (fine) and with 2 when it cannot read the file: then stop, so that a
# half-read copy never replaces the file.
grep -v -E '^(APP_URL|APP_API_TOKEN)=' "$ENV_FILE" >"$tmp" || [ "$?" -eq 1 ]
printf 'APP_URL=%s\nAPP_API_TOKEN=%s\n' "$url" "$token" >>"$tmp"
unset token
chown "root:$GROUP" "$tmp"
chmod 0640 "$tmp"
mv "$tmp" "$ENV_FILE"
trap - EXIT

systemctl restart "$SERVICE"
echo "Saved, and $SERVICE restarted. Check it: journalctl -u $SERVICE -n 30 --no-pager | grep -E 'Listening|spool|app'"
