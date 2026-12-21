#!/usr/bin/env bash
# Sourced by Hive's agent: $khs (total, kH/s: keys per second / 1000) and $stats (JSON) from the file bbsearch writes
# every 2 s (--stats). A key checked is shown as a hash. Temperatures and fans from Hive's own gpu-stats, matched by
# PCI bus; the processor (--cpu in the extra config) has neither: bus null, temperature and fan 0.
. /hive/miners/custom/bbsearch/h-manifest.conf

khs=0
stats=null
if [[ -s $BBSEARCH_STATS ]] && (( $(date +%s) - $(stat -c %Y "$BBSEARCH_STATS") < 60 )); then
    bb_s=$(< "$BBSEARCH_STATS")
    bb_g=$(cat /run/hive/gpu-stats.json 2>/dev/null)
    [[ -z $bb_g ]] && bb_g='{}'
    bb_temp=()
    bb_fan=()
    for bb_bus in $(jq -r '.gpus[] | select(.running) | .bus' <<< "$bb_s"); do
        [[ $bb_bus == null ]] && { bb_temp+=(0); bb_fan+=(0); continue; }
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
        [.gpus[] | select(.running)] as $g | {
            hs: [$g[] | .rate / 1000 | floor],
            hs_units: "khs",
            temp: $temp,
            fan: $fan,
            uptime: .uptime,
            ver: .version,
            ar: [([.gpus[].credited] | add // 0), ([.gpus[].refused] | add // 0)],
            bus_numbers: [$g[] | .bus]
        }' <<< "$bb_s")
fi
[[ -z $khs ]] && khs=0
[[ -z $stats ]] && stats=null
