#!/usr/bin/env bash
# Spike D (AP-05): sets the plate type of every plate in a 3MF and drops the sliced results, so that the 3MF can
# be sliced again with that plate type. Not needed for the plate type itself: the command line takes it as
# --curr-bed-type "<plate type>" (corrected 2026-12-18; spike D had only tried --curr_bed_type).
#
#   bash slicer/set-bed-type.sh <in.3mf> "<plate type>" <out.3mf>
#
# Plate types as OrcaSlicer names them, e.g. "Textured PEI Plate", "Cool Plate", "Engineering Plate",
# "High Temp Plate", "Supertack Plate". Typically the input is a .gcode.3mf that slice.sh made from an STL.
set -euo pipefail

[ $# -eq 3 ] || { sed -n '2,10p' "$0" >&2; exit 2; }
in="$(realpath "$1")"
bed="$2"
out="$(realpath -m "$3")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cd "$work"
unzip -q "$in"
rm -f Metadata/plate_*.gcode Metadata/plate_*.gcode.md5 Metadata/plate_*.statistics.json Metadata/slice_info.config \
  Metadata/plate_*.png Metadata/top_*.png Metadata/pick_*.png Metadata/plate_no_light_*.png
sed -i '/<metadata key="bed_type"/d' Metadata/model_settings.config
sed -i "s|\(\s*\)<metadata key=\"plater_id\" value=\"\([0-9]*\)\"/>|&\n\1<metadata key=\"bed_type\" value=\"$bed\"/>|" \
  Metadata/model_settings.config
grep -q "key=\"bed_type\" value=\"$bed\"" Metadata/model_settings.config || { echo "error: no plate found" >&2; exit 1; }
rm -f "$out"
zip -q -r -X "$out" .
echo "wrote $out with plate type \"$bed\""
