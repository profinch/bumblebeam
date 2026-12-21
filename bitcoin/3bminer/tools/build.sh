#!/bin/bash
# usage: tools/build.sh <board> [--no-puzzle] [idf.py args...]   boards: the folders in firmware/boards/
# one source tree, one version; per-board sdkconfig in build/<board>/, images in dist/
# --no-puzzle: mining only (CONFIG_PUZZLE=n, firmware/nopuzzle.defaults) in build/<board>-nopuzzle/ -> dist/3bminer-<board>-<version>-nopuzzle.bin
set -e
cd "$(dirname "$0")/.."
R=$PWD; B=${1:?board}; shift || true
D=$B; X=; S=; [ "$1" = --no-puzzle ] && { shift; D=$B-nopuzzle; X=-nopuzzle; S=";nopuzzle.defaults"; }
# PZ_BENCH=1: the bench build (pz_bench.c: no pool) in its own build dir, its image named -bench: never a release one
[ "$PZ_BENCH" = 1 ] && { D=$D-bench; X=$X-bench; }
[ -f firmware/boards/$B/sdkconfig.defaults ] || { echo "unknown board $B"; exit 1; }
[ -n "$S" ] && grep -q '^# 3bminer: puzzle only' firmware/boards/$B/sdkconfig.defaults && { echo "$B is puzzle only: no -nopuzzle image"; exit 1; }
# the chip comes from the board's defaults (CONFIG_IDF_TARGET, esp32 when it says none): idf.py does not take it from there itself
T=$(sed -n 's/^CONFIG_IDF_TARGET="\(.*\)"/\1/p' firmware/boards/$B/sdkconfig.defaults); T=${T:-esp32}
# A board with an `idf` file (the P4 Mini: 5.5, for its USB host's hubs) builds with that ESP-IDF (~/esp/esp-idf-v<it>) from a copy of
# firmware/ in build/<dir>-src: the managed components and their lock are per IDF, so it keeps its own lock in its board folder
F=firmware
if [ -f firmware/boards/$B/idf ]; then
    I=$(tr -d ' \n' < firmware/boards/$B/idf); . ~/esp/esp-idf-v$I/export.sh >/dev/null 2>&1
    F=build/$D-src/firmware; rm -rf build/$D-src; mkdir -p build/$D-src/tools && cp tools/gzip_www.py build/$D-src/tools/
    (cd firmware && find . -path ./managed_components -prune -o -name dependencies.lock -prune -o -type f -print | cpio -pdmu --quiet "$R/$F")
    [ -f firmware/boards/$B/dependencies.lock ] && cp firmware/boards/$B/dependencies.lock $F/dependencies.lock
    # a board may name its own components (the WT0132P4: no radio, no USB host)
    [ -f firmware/boards/$B/idf_component.yml ] && cp firmware/boards/$B/idf_component.yml $F/main/idf_component.yml
else
    . ~/esp/esp-idf/export.sh >/dev/null 2>&1
fi
idf.py -C $F -B build/$D -DIDF_TARGET=$T -DSDKCONFIG=$R/build/$D/sdkconfig -DSDKCONFIG_DEFAULTS="sdkconfig.defaults;boards/$B/sdkconfig.defaults$S" "${@:-build}"
# a local component (override_path, firmware/vendor) is locked by its absolute path in the staged copy: kept relative to
# firmware/ instead (no machine's paths in the repository; the component manager resolves it again on the next build)
[ "$F" != firmware ] && sed "s#$(cd $F && pwd)/##" $F/dependencies.lock > firmware/boards/$B/dependencies.lock
V=$(grep -m1 'FW_VERSION "' firmware/main/version.h | cut -d'"' -f2)
mkdir -p dist && cp build/$D/3bminer.bin dist/3bminer-$B-$V$X.bin
cp build/$D/bootloader/bootloader.bin dist/bootloader-$B.bin; cp build/$D/partition_table/partition-table.bin dist/partition-table.bin; cp build/$D/ota_data_initial.bin dist/ota_data_initial.bin
ls -la dist/3bminer-$B-$V$X.bin
