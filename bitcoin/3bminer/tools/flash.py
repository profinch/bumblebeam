#!/usr/bin/env python3
"""The first flash of 3BMiner over USB, for any supported board, on Windows, macOS and Linux.

    python flash.py <board> [port] [--no-puzzle]
    python flash.py devkit                 # esptool finds the port itself
    python flash.py tdisplay-s3 COM5       # Windows
    python flash.py c3-supermini /dev/ttyACM0 --no-puzzle

Writes the bootloader, the partition table, the OTA data and the image at the board's chip offsets. The files come
from the folder this script is in (a release's files downloaded into one folder), else from ../dist (after
tools/build.sh), else from --dir <folder>. Needs esptool: pip install esptool. Later updates go over Wi-Fi.
"""
import argparse, os, re, subprocess, sys

BOARDS = {   # board: (chip, bootloader offset, what it is)
    "devkit":       ("esp32",   "0x1000", "ESP32 DevKit (WROOM-32 / 32D / 32E, DOIT DevKit V1, ESP-32S)"),
    "esp32cam":     ("esp32",   "0x1000", "AI-Thinker ESP32-CAM (flash through the ESP32-CAM-MB)"),
    "wrover":       ("esp32",   "0x1000", "ESP32-WROVER-E devkit"),
    "tdisplay-s3":  ("esp32s3", "0x0",    "LILYGO T-Display-S3"),
    "c3-supermini": ("esp32c3", "0x0",    "ESP32-C3 SuperMini"),
    "xiao-c6":      ("esp32c6", "0x0",    "Seeed XIAO ESP32-C6"),
    "p4-mini":      ("esp32p4", "0x2000", "ESP32-P4 Mini with an ESP32-C6 for Wi-Fi"),
}

def version_key(name):
    m = re.search(r"-(\d+(?:\.\d+)*)(?:-nopuzzle)?\.bin$", name)
    return [int(x) for x in m.group(1).split(".")] if m else []

def find_dir(board, given):
    here = os.path.dirname(os.path.abspath(__file__))
    for d in ([given] if given else []) + [here, os.path.join(here, "..", "dist"), os.getcwd()]:
        if d and os.path.isfile(os.path.join(d, f"bootloader-{board}.bin")):
            return os.path.normpath(d)
    return None

def main():
    p = argparse.ArgumentParser(description="Flash 3BMiner over USB.", epilog="boards: " + ", ".join(BOARDS))
    p.add_argument("board", choices=BOARDS, metavar="board", help="one of: " + ", ".join(BOARDS))
    p.add_argument("port", nargs="?", help="serial port (COM5, /dev/ttyUSB0, /dev/cu.usbserial-...); found by esptool if left out")
    p.add_argument("--no-puzzle", action="store_true", help="the mining-only image")
    p.add_argument("--dir", help="the folder with the .bin files")
    p.add_argument("--erase", action="store_true", help="erase the whole flash first (forgets Wi-Fi and settings)")
    a = p.parse_args()
    chip, boot, what = BOARDS[a.board]
    d = find_dir(a.board, a.dir)
    if not d:
        sys.exit(f"bootloader-{a.board}.bin not found: put the release's files for {a.board} next to this script or pass --dir")
    suffix = "-nopuzzle.bin" if a.no_puzzle else ".bin"
    imgs = [f for f in os.listdir(d) if f.startswith(f"3bminer-{a.board}-") and f.endswith(suffix)
            and (a.no_puzzle or not f.endswith("-nopuzzle.bin")) and version_key(f)]
    if not imgs:
        sys.exit(f"no 3bminer-{a.board}-<version>{suffix} in {d}")
    img = max(imgs, key=version_key)
    for f in ("partition-table.bin", "ota_data_initial.bin"):
        if not os.path.isfile(os.path.join(d, f)):
            sys.exit(f"{f} missing in {d}")
    try:
        import esptool  # noqa: F401
    except ImportError:
        sys.exit("esptool is not installed: pip install esptool")
    base = [sys.executable, "-m", "esptool", "--chip", chip] + (["--port", a.port] if a.port else []) + ["--baud", "460800"]
    print(f"{what}: {img}" + (f" on {a.port}" if a.port else ""), flush=True)
    if a.erase:
        subprocess.run(base + ["erase_flash"], check=True)
    r = subprocess.run(base + ["write_flash", boot, os.path.join(d, f"bootloader-{a.board}.bin"),
                               "0x8000", os.path.join(d, "partition-table.bin"),
                               "0xe000", os.path.join(d, "ota_data_initial.bin"),
                               "0x10000", os.path.join(d, img)])
    if r.returncode:
        sys.exit("flashing failed: see docs/flash.md (the BOOT button, the USB cable, the port)")
    print("done. A board with no Wi-Fi saved opens its set-up network 3BMiner-xxxxxx: join it and open http://192.168.4.1/")

if __name__ == "__main__":
    main()
