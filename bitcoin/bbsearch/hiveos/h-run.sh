#!/usr/bin/env bash
# Started by Hive in its "miner" screen session. Keys 1..5 in that screen (miner, then Ctrl-A D to leave) set the
# power: 10, 25, 50, 75, 100%.
cd "$(dirname "$0")"
. ./h-manifest.conf
mkdir -p "$(dirname "$CUSTOM_LOG_BASENAME")" "$BBSEARCH_HOME"
if [[ ! -s $CUSTOM_CONFIG_FILENAME ]]; then
    echo "bbsearch: no $CUSTOM_CONFIG_FILENAME: start it from a flight sheet"
    exit 1
fi
# a stop lets bbsearch finish the pieces in progress (a piece given back unsearched counts against the address): a
# restart waits for that one to end, so two never search on the same cards. A lease of a fast card takes up to ~5 min;
# past 6 min it is told to quit (Ctrl-C again: it gives back what is not finished and ends in ~2 s), then killed. Never
# while it holds a found key no disk took ("unsaved" in its stats): that one is waited for until the pool has it.
# Only this folder's bbsearch: one started by hand from elsewhere is left alone
here=$(pwd -P)
running() {
    local p
    for p in $(pgrep -x bbsearch); do
        [[ $(readlink "/proc/$p/exe") == "$here/bbsearch"* ]] && echo "$p"
    done
}
i=0 told=0
while pids=$(running); [[ -n $pids ]]; do
    [[ $i == 0 ]] && echo "bbsearch: waiting for the previous run to finish its pieces (up to 6 min)..."
    if (( i >= 360 )) && grep -qs '"unsaved":true' "$BBSEARCH_STATS"; then
        (( told++ % 60 )) || echo "bbsearch: the previous run holds a FOUND KEY that is not saved on disk: waiting until the pool has it. Free some disk space, check the network, do NOT reboot"
        sleep 1
        continue
    fi
    [[ $i == 360 || $i == 363 ]] && kill -INT $pids
    (( i >= 370 )) && kill -KILL $pids
    # not even that ends it: it is stuck in the driver of a card that hangs
    if (( i >= 430 )); then echo "bbsearch: the previous run cannot be ended (a hung card?): starting beside it. Reboot the rig if a card stays at 0"; break; fi
    i=$((i + 1))
    sleep 1
done
rm -f "$BBSEARCH_STATS"
./bbsearch $(< "$CUSTOM_CONFIG_FILENAME") 2>&1 | tee --append "$CUSTOM_LOG_BASENAME.log"
