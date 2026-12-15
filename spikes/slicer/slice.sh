#!/usr/bin/env bash
# Spike D (AP-05): slices one model with OrcaSlicer's command line, as the bridge would: no display, no
# network, the owner's presets from the data folder. Prints time, memory and what the result says.
#
#   bash slicer/slice.sh <model.stl | model.3mf> <out dir> [more OrcaSlicer options, e.g. --rotate-x 90]
#
#   MACHINE, PROCESS, FILAMENT  preset names in $ORCA_DATA/user/default (defaults: the three in slicer/profiles)
#   THUMBNAILS=1                run in a virtual display, so that the 3MF gets its pictures (needs Xvfb)
#   NETWORK=1                   allow the network (default: none, with unshare -n; needs root)
#   ORCA_DIR, ORCA_DATA         as in setup.sh
set -euo pipefail

[ $# -ge 2 ] || { sed -n '2,12p' "$0" >&2; exit 2; }
model="$(realpath "$1")"
out="$(realpath -m "$2")"
shift 2
ORCA_DIR="${ORCA_DIR:-/opt/orca-spike}"
ORCA_DATA="${ORCA_DATA:-/var/lib/orca-spike}"
MACHINE="${MACHINE:-P2S 0.4 nozzle (spike)}"
PROCESS="${PROCESS:-0.20mm with tree supports (spike)}"
FILAMENT="${FILAMENT:-PLA (spike)}"
user="$ORCA_DATA/user/default"
name="$(basename "${model%.*}")"

mkdir -p "$out"
rm -f "$out/$name.gcode.3mf" "$out"/plate_*.gcode "$out"/plate_*.statistics.json "$out/result.json" "$out"/0*.log

# --ensure-on-bed: without it, what a turn moves below the bed is cut off without a word
orca=("$ORCA_DIR/squashfs-root/AppRun"
  --datadir "$ORCA_DATA"
  --load-settings "$user/machine/$MACHINE.json;$user/process/$PROCESS.json"
  --load-filaments "$user/filament/$FILAMENT.json"
  --orient 0 --arrange 1 --ensure-on-bed "$@"
  --slice 0 --export-statistics --outputdir "$out" --export-3mf "$name.gcode.3mf" "$model")
# A clean environment: no DISPLAY, WAYLAND_DISPLAY or XDG_RUNTIME_DIR, as on a server without a screen.
# xvfb-run comes after env -i, so that the DISPLAY it sets reaches OrcaSlicer.
[ "${THUMBNAILS:-0}" = 1 ] && orca=(xvfb-run -a -s "-screen 0 1280x800x24" "${orca[@]}")
cmd=(env -i PATH=/usr/bin:/bin HOME="$ORCA_DATA" "${orca[@]}")
[ "${NETWORK:-0}" = 1 ] || cmd=(unshare -n "${cmd[@]}")

set +e
(cd "$out" && /usr/bin/time -f "%e s, %M KB at most, %P CPU" -o "$out/time.txt" "${cmd[@]}" >"$out/run.log" 2>&1)
code=$?
set -e
echo "exit $code: $(cat "$out/time.txt" | tail -1)"
[ -f "$out/result.json" ] && grep -E '"error_string"|"return_code"' "$out/result.json" | tr -d '\t'
grep -h 'skip thumbnail' "$out"/0*.log 2>/dev/null | sort -u || true
[ -f "$out/$name.gcode.3mf" ] || exit 1
cd "$out"
echo "3MF: $(du -h "$name.gcode.3mf" | cut -f1), pictures: $(unzip -l "$name.gcode.3mf" | grep -c '\.png$')"
unzip -p "$name.gcode.3mf" Metadata/slice_info.config | grep -o -E 'printer_model_id" value="[^"]*"|tray_info_idx="[^"]*"|key="(prediction|weight)" value="[^"]*"' | tr '\n' ' '
echo
unzip -p "$name.gcode.3mf" Metadata/plate_1.json | grep -o '"bed_type":"[^"]*"' || true
grep -m1 '^; max_z_height' plate_1.gcode
echo "support sections in the G-code: $(grep -c '^; FEATURE: Support' plate_1.gcode || true)"
