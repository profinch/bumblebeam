#!/usr/bin/env bash
# Sourced by Hive when the miner starts: the flight sheet into bbsearch's arguments.
#   Wallet (CUSTOM_TEMPLATE): your Bitcoin address, as %WAL% (a ".worker" after it is dropped)
#   Pool URL (CUSTOM_URL):    empty, or another pool server (https://...)
#   Extra config (CUSTOM_USER_CONFIG): more options, e.g. --power 50 --gpus 0,1 --ref <inviter's address>
. /hive/miners/custom/bbsearch/h-manifest.conf

bb_addr=${CUSTOM_TEMPLATE%%.*}
bb_addr=${bb_addr//[[:space:]]/}
if [[ -z $bb_addr ]]; then
    echo "bbsearch: no address: set the wallet template to your Bitcoin address (%WAL%) in the flight sheet"
    bb_addr=missing-address
fi
bb_args="--addr $bb_addr --out $BBSEARCH_HOME --stats $BBSEARCH_STATS"
[[ $CUSTOM_URL =~ ^https?:// ]] && bb_args+=" --server $CUSTOM_URL"
[[ -n $CUSTOM_USER_CONFIG ]] && bb_args+=" $CUSTOM_USER_CONFIG"
echo "$bb_args" > "$CUSTOM_CONFIG_FILENAME"
