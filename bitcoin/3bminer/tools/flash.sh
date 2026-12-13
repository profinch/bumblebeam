#!/bin/bash
# The first flash over USB: bootloader, partition table, OTA data and the image at the board's chip offsets.
#   tools/flash.sh <board> [port] [--no-puzzle]
#   tools/flash.sh devkit                    # esptool finds the port itself
#   tools/flash.sh tdisplay-s3 /dev/ttyACM0
#   tools/flash.sh c3-supermini COM5 --no-puzzle
# Files come from dist/ (after tools/build.sh), or from the current directory (a release's files downloaded into one
# folder), or from DIST=<dir>. Needs esptool (pip install esptool). Later updates go over Wi-Fi (the Firmware page).
set -e
B=; PORT=; X=
for a in "$@"; do case "$a" in --no-puzzle) X=-nopuzzle;; -h|--help) sed -n 2,8p "$0"; exit 0;; *) if [ -z "$B" ]; then B=$a; else PORT=$a; fi;; esac; done
[ -n "$B" ] || { sed -n 2,8p "$0"; exit 1; }
case "$B" in
    devkit|esp32cam|wrover) CHIP=esp32; BOOT=0x1000;;
    tdisplay-s3) CHIP=esp32s3; BOOT=0x0;;
    c3-supermini) CHIP=esp32c3; BOOT=0x0;;
    xiao-c6) CHIP=esp32c6; BOOT=0x0;;
    p4-mini) CHIP=esp32p4; BOOT=0x2000;;
    *) echo "unknown board '$B': devkit, esp32cam, wrover, tdisplay-s3, c3-supermini, xiao-c6, p4-mini" >&2; exit 1;;
esac
HERE=$(cd "$(dirname "$0")/.." && pwd)
if [ -n "$DIST" ]; then D=$DIST; elif [ -f "bootloader-$B.bin" ]; then D=.; else D=$HERE/dist; fi
# the newest version of the board's image (1.10 after 1.9)
IMG=$(ls "$D"/3bminer-"$B"-[0-9]*"$X".bin 2>/dev/null | grep -E -- "-[0-9.]+$X\.bin$" | sort -V | tail -1)
for f in "$D/bootloader-$B.bin" "$D/partition-table.bin" "$D/ota_data_initial.bin" "$IMG"; do
    [ -n "$f" ] && [ -f "$f" ] || { echo "missing in $D: bootloader-$B.bin, partition-table.bin, ota_data_initial.bin or 3bminer-$B-<version>$X.bin" >&2; exit 1; }
done
if command -v esptool.py >/dev/null; then ET=(esptool.py); elif command -v esptool >/dev/null; then ET=(esptool); else ET=(python3 -m esptool); fi
echo "flashing $(basename "$IMG") to $CHIP${PORT:+ on $PORT}"
"${ET[@]}" --chip "$CHIP" ${PORT:+--port "$PORT"} --baud 460800 write_flash \
    "$BOOT" "$D/bootloader-$B.bin" 0x8000 "$D/partition-table.bin" 0xe000 "$D/ota_data_initial.bin" 0x10000 "$IMG"
echo "done: the board opens its set-up network 3BMiner-xxxxxx (http://192.168.4.1/) unless it already has Wi-Fi saved"
