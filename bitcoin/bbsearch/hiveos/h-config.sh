#!/usr/bin/env bash
# Sourced by Hive when the miner starts: the flight sheet into bbsearch's arguments.
#   Wallet (CUSTOM_TEMPLATE): your Bitcoin address, as %WAL% or %WAL%.%WORKER_NAME%: the part after the dot (else the
#                             rig's own name) is the worker name the pool groups this rig's cards under, shown on
#                             the address's page of the pool, which is public (--worker in the extra config sets another)
#   Pool URL (CUSTOM_URL):    empty, or another pool server (https://...)
#   Extra config (CUSTOM_USER_CONFIG): more options, e.g. --power 50 --gpus 0,1 --ref <inviter's address>;
#                             --cpu --gpu: the processor too
. /hive/miners/custom/bbsearch/h-manifest.conf

bb_addr=${CUSTOM_TEMPLATE%%.*}
bb_addr=${bb_addr//[[:space:]]/}
if [[ -z $bb_addr ]]; then
    echo "bbsearch: no address: set the wallet template to your Bitcoin address (%WAL%) in the flight sheet"
    bb_addr=missing-address
fi
# the worker name: after the address's dot, else the rig's name (WORKER_NAME, from Hive's rig.conf); what bbsearch takes
# (letters, digits . _ -, at most 32; spaces too, but not here: the arguments are split on them)
bb_worker=
[[ $CUSTOM_TEMPLATE == *.* ]] && bb_worker=${CUSTOM_TEMPLATE#*.}
if [[ -z $bb_worker && -z $WORKER_NAME && -r /hive-config/rig.conf ]]; then
    WORKER_NAME=$(. /hive-config/rig.conf >/dev/null 2>&1; echo "$WORKER_NAME")
fi
[[ -z $bb_worker ]] && bb_worker=$WORKER_NAME
bb_worker=${bb_worker//[^A-Za-z0-9._-]/-}
bb_worker=${bb_worker:0:32}
# nothing of it left but dashes (a name in another alphabet): no worker name rather than "-----"
[[ $bb_worker =~ [A-Za-z0-9] ]] || bb_worker=
bb_args="--addr $bb_addr --out $BBSEARCH_HOME --stats $BBSEARCH_STATS"
[[ -n $bb_worker && $CUSTOM_USER_CONFIG != *--worker* ]] && bb_args+=" --worker $bb_worker"
[[ $CUSTOM_URL =~ ^https?:// ]] && bb_args+=" --server $CUSTOM_URL"
[[ -n $CUSTOM_USER_CONFIG ]] && bb_args+=" $CUSTOM_USER_CONFIG"
echo "$bb_args" > "$CUSTOM_CONFIG_FILENAME"
