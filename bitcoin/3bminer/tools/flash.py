#!/usr/bin/env python3
"""The first flash of 3BMiner over USB, for any supported board, on Windows, macOS and Linux.

    python flash.py <board> [port] [--no-puzzle]
    python flash.py devkit                 # esptool finds the port itself
    python flash.py tdisplay-s3 COM5       # Windows
    python flash.py c3-supermini /dev/ttyACM0 --no-puzzle
    python flash.py wt0132-p4 COM7 --wallet bc1q... --worker wt1   # a board with no radio: its settings go in now

Writes the bootloader, the partition table, the OTA data and the image at the board's chip offsets. The files come
from the folder this script is in (a release's files downloaded into one folder), else from ../dist (after
tools/build.sh), else from --dir <folder>. Needs esptool: pip install esptool. Later updates go over Wi-Fi.
A board with no radio (wt0132-p4) works only behind a head and has no page: its payout address and name are written
with the first flash as its settings (an NVS image: pip install esp-idf-nvs-partition-gen), and it is updated over USB
the same way (without --wallet only the image is written: the settings stay).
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
    "wt0132-p4":    ("esp32p4", "0x2000", "Wireless-Tag WT0132P4-A1 (ESP32-P4 v3.x, no radio: behind a head only)"),
}
NO_RADIO = {"wt0132-p4"}   # puzzle search through a head only; settings with the flash

def nvs_image(path, wallet, worker, pool, port):
    """the board's settings as the NVS partition (namespace miner, the per-key form config.c reads without a blob)"""
    import tempfile
    rows = ["key,type,encoding,value", "miner,namespace,,", f"wallet,data,string,{wallet}", f"worker,data,string,{worker}",
            f"pool,data,string,{pool}", f"port,data,u16,{port}", "tz,data,string,UTC0"]
    with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False) as f:
        f.write("\n".join(rows) + "\n"); csv = f.name
    try:
        r = subprocess.run([sys.executable, "-m", "esp_idf_nvs_partition_gen", "generate", csv, path, "0x5000"], capture_output=True, text=True)
    finally:
        os.unlink(csv)
    if r.returncode or not os.path.isfile(path):
        sys.exit("could not make the settings image: pip install esp-idf-nvs-partition-gen\n" + r.stderr[-400:])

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
    p.add_argument("--wallet", help="no-radio boards: the payout address (puzzle finds and shares go to it)")
    p.add_argument("--worker", help="no-radio boards: the board's name in the pool (default: wt0132)")
    p.add_argument("--pool", default="solobtc.nmminer.com:3333", help="no-radio boards: the mining pool host:port kept in the settings")
    a = p.parse_args()
    chip, boot, what = BOARDS[a.board]
    nvs = None
    if a.board in NO_RADIO:
        if a.no_puzzle:
            sys.exit(f"{a.board} has no radio: puzzle search through a head is all it does (no -nopuzzle image)")
        if a.wallet:
            if not re.fullmatch(r"[A-Za-z0-9]{20,90}", a.wallet):
                sys.exit("--wallet: a Bitcoin address (letters and digits)")
            wk = a.worker or "wt0132"
            if not re.fullmatch(r"[A-Za-z0-9_.-]{1,31}", wk):
                sys.exit("--worker: 1..31 of letters, digits, '.', '_', '-'")
            host, _, port = a.pool.rpartition(":")
            if not host or not port.isdigit() or not 0 < int(port) < 65536 or not re.fullmatch(r"[A-Za-z0-9.-]{1,63}", host):
                sys.exit("--pool: host:port")
            import tempfile
            nvs = os.path.join(tempfile.gettempdir(), f"3bminer-{a.board}-settings.bin")
            nvs_image(nvs, a.wallet, wk, host, int(port))
        elif a.erase:
            sys.exit(f"{a.board} with --erase needs --wallet (it has no page to set one later)")
        else:
            print("no --wallet: only the image is written, the board's settings stay as they are", flush=True)
    elif a.wallet or a.worker:
        sys.exit("--wallet and --worker are for boards with no radio; this one is set up from its page")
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
    if a.board in NO_RADIO and not nvs and not a.erase:
        r = subprocess.run(base + ["write_flash", "0x10000", os.path.join(d, img)])   # an update: the image only
    else:
        r = subprocess.run(base + ["write_flash", boot, os.path.join(d, f"bootloader-{a.board}.bin"),
                                   "0x8000", os.path.join(d, "partition-table.bin")]
                           + (["0x9000", nvs] if nvs else [])
                           + ["0xe000", os.path.join(d, "ota_data_initial.bin"),
                              "0x10000", os.path.join(d, img)])
    if nvs:
        os.unlink(nvs)
    if r.returncode:
        sys.exit("flashing failed: see docs/flash.md (the BOOT button, the USB cable, the port)")
    if a.board in NO_RADIO:
        print("done. Plug it into a head's USB hub (its FUSB port): it searches through the head, shown on the head's Head card")
    else:
        print("done. A board with no Wi-Fi saved opens its set-up network 3BMiner-xxxxxx: join it and open http://192.168.4.1/")

if __name__ == "__main__":
    main()
