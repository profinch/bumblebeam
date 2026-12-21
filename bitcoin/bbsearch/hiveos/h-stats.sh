#!/usr/bin/env bash
# Sourced by Hive's agent: $khs (total, kH/s: keys per second / 1000) and $stats (JSON) from the file bbsearch writes
# every 2 s (--stats). A key checked is shown as a hash. Temperatures and fans from Hive's own gpu-stats, matched by
# PCI bus. The processor (--cpu in the extra config) has no bus, so beside cards it is no row of its own (a row without
# one might shift theirs): its speed is in the total. Alone it is the one row, without bus numbers.
. /hive/miners/custom/bbsearch/h-manifest.conf

khs=0
stats=null
if [[ -s $BBSEARCH_STATS ]] && (( $(date +%s) - $(stat -c %Y "$BBSEARCH_STATS") < 60 )); then
    bb_s=$(< "$BBSEARCH_STATS")
    bb_g=$(cat /run/hive/gpu-stats.json 2>/dev/null)
    [[ -z $bb_g ]] && bb_g='{}'
    bb_temp=()
    bb_fan=()
    for bb_bus in $(jq -r '.gpus[] | select(.running and .bus != null) | .bus' <<< "$bb_s"); do
        bb_id=$(printf '%02x:' "$bb_bus")
        bb_i=$(jq --arg id "$bb_id" '[(.busids // [])[] | ascii_downcase | startswith($id)] | index(true) // -1' <<< "$bb_g")
        if (( bb_i >= 0 )); then
            bb_temp+=("$(jq ".temp[$bb_i] // 0" <<< "$bb_g")")
            bb_fan+=("$(jq ".fan[$bb_i] // 0" <<< "$bb_g")")
        else
            bb_temp+=(0)
            bb_fan+=(0)
        fi
    done
    khs=$(jq '[.gpus[] | select(.running) | .rate] | add // 0 | . / 1000' <<< "$bb_s")
    stats=$(jq -c --argjson temp "[$(IFS=,; echo "${bb_temp[*]}")]" --argjson fan "[$(IFS=,; echo "${bb_fan[*]}")]" '
        [.gpus[] | select(.running)] as $all | [$all[] | select(.bus != null)] as $c | (if ($c | length) > 0 then $c else $all end) as $g | {
            hs: [$g[] | .rate / 1000 | floor],
            hs_units: "khs",
            temp: $temp,
            fan: $fan,
            uptime: .uptime,
            ver: .version,
            ar: [([.gpus[].credited] | add // 0), ([.gpus[].refused] | add // 0)],
            bus_numbers: [$c[] | .bus]
        } | if (.bus_numbers | length) == 0 then del(.bus_numbers) | .temp = [.hs[] | 0] | .fan = [.hs[] | 0] else . end' <<< "$bb_s")
fi
[[ -z $khs ]] && khs=0
[[ -z $stats ]] && stats=null
