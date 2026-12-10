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
# restart waits for that one to end, so two never search on the same cards
for i in $(seq 1 120); do
    pgrep -x bbsearch >/dev/null || break
    [[ $i == 1 ]] && echo "bbsearch: waiting for the previous run to finish its pieces..."
    sleep 1
done
rm -f "$BBSEARCH_STATS"
./bbsearch $(< "$CUSTOM_CONFIG_FILENAME") 2>&1 | tee --append "$CUSTOM_LOG_BASENAME.log"
