#!/usr/bin/env bash
# Spike D (AP-05): OrcaSlicer's Linux build, set up for command-line use on Debian 13 without a display.
#
#   sudo bash slicer/setup.sh
#
# Installs Debian packages, unpacks OrcaSlicer below $ORCA_DIR and prepares the data folder $ORCA_DATA that the
# command line resolves "inherits" against. Writes nothing else. Run it again at any time; it skips what is done.
#
#   ORCA_VERSION, ORCA_SHA256   the release and the SHA-256 of its AppImage (default: 2.5.4, as on the desktop)
#   ORCA_DIR                    default /opt/orca-spike
#   ORCA_DATA                   default /var/lib/orca-spike
#   WITH_THUMBNAILS=0           leave out Xvfb and Mesa (without them the 3MF gets no pictures)
set -euo pipefail

ORCA_VERSION="${ORCA_VERSION:-2.5.4}"
ORCA_SHA256="${ORCA_SHA256:-aea86c5739040cec064a9e39b60ed3ac2eaa9e8955d2f5a72a2dc021cb91f594}"
ORCA_DIR="${ORCA_DIR:-/opt/orca-spike}"
ORCA_DATA="${ORCA_DATA:-/var/lib/orca-spike}"
WITH_THUMBNAILS="${WITH_THUMBNAILS:-1}"
here="$(cd "$(dirname "$0")" && pwd)"
url="https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v${ORCA_VERSION}/OrcaSlicer_Linux_AppImage_Ubuntu2404_V${ORCA_VERSION}.AppImage"

[ "$(id -u)" = 0 ] || { echo "error: run as root (sudo)" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive

# What the binary links against and the AppImage does not bring (found with ldd on 2.5.4)
packages=(curl ca-certificates zip unzip time
  libgtk-3-0t64 libwebkit2gtk-4.1-0 libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 libsecret-1-0 libsoup-3.0-0
  libegl1 libgl1 libopengl0 libglx0 libwayland-client0 libwayland-egl1 libwayland-server0 libxkbcommon0
  libsm6 libice6 libx11-6 libxext6 libfontconfig1)
# A virtual display with software OpenGL, only for the pictures in the 3MF
[ "$WITH_THUMBNAILS" = 1 ] && packages+=(xvfb xauth libgl1-mesa-dri libglx-mesa0 libegl-mesa0)

used_before=$(df --output=used -k / | tail -1)
apt-get update -qq
apt-get install -y -qq --no-install-recommends "${packages[@]}" >/dev/null
echo "packages: $(( ($(df --output=used -k / | tail -1) - used_before) / 1024 )) MB more on the disk"

mkdir -p "$ORCA_DIR"
cd "$ORCA_DIR"
if [ ! -x squashfs-root/AppRun ]; then
  curl -fsSL -o orca.AppImage "$url"
  echo "$ORCA_SHA256  orca.AppImage" | sha256sum -c -
  chmod +x orca.AppImage
  ./orca.AppImage --appimage-extract >/dev/null # unpacking needs no FUSE
  rm orca.AppImage
fi
echo "OrcaSlicer: $(du -sh "$ORCA_DIR/squashfs-root" | cut -f1) in $ORCA_DIR"
res="$ORCA_DIR/squashfs-root/resources"

# Workaround: since the profiles are packed into .opc files (2.5), the command line still looks for the printer's
# model id in profiles/BBL/machine_full/<printer_model>.json, which no longer exists, and leaves
# printer_model_id in slice_info.config empty. N7 is the P2S (resources/printers/N7.json).
mkdir -p "$res/profiles/BBL/machine_full"
printf '{ "model_id": "N7" }\n' >"$res/profiles/BBL/machine_full/Bambu Lab P2S.json"

# The data folder as the GUI leaves it after its first start: the system profiles in system/, the user's
# presets in user/default/{machine,process,filament}. The command line finds a user preset only there.
mkdir -p "$ORCA_DATA/system" "$ORCA_DATA/user/default/machine" "$ORCA_DATA/user/default/process" \
  "$ORCA_DATA/user/default/filament"
cp "$res"/profiles/BBL.opc "$res"/profiles/OrcaFilamentLibrary.opc "$res"/profiles/Custom.opc "$ORCA_DATA/system/"
for type in machine process filament; do
  for preset in "$here/profiles/$type"/*.json; do
    target="$ORCA_DATA/user/default/$type/$(basename "$preset")"
    [ -e "$target" ] || cp "$preset" "$target"
  done
done
echo "data folder: $ORCA_DATA"
ls "$ORCA_DATA/user/default"/*
