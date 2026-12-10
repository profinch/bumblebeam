#!/bin/sh
# The HiveOS custom miner package: bbsearch-<version>.tar.gz with bbsearch/ (the Linux release binary and the h-*
# scripts of hiveos/). Run after tools/release-linux.sh (needs ./bbsearch, the release build).
# In a flight sheet: Miner "Custom", Installation URL = where this archive is served, Hash algorithm empty,
# Wallet and worker template %WAL% (a BTC wallet: your Bitcoin address), Pool URL empty, Extra config e.g. --power 50.
set -eu
cd "$(dirname "$0")/.."
v=${VERSION:-$(sed -n 's/^VERSION *?= *//p' Makefile)}
case "$v" in *-*) echo "a HiveOS package version has no '-': $v" >&2; exit 1 ;; esac
test -x bbsearch || { echo "no ./bbsearch: tools/release-linux.sh first" >&2; exit 1; }
./bbsearch --version | grep -qx "bbsearch $v" || { echo "./bbsearch is not version $v" >&2; exit 1; }
d=$(mktemp -d)
mkdir "$d/bbsearch"
cp bbsearch hiveos/h-config.sh hiveos/h-run.sh hiveos/h-stats.sh "$d/bbsearch/"
sed "s/@VERSION@/$v/" hiveos/h-manifest.conf > "$d/bbsearch/h-manifest.conf"
chmod 755 "$d/bbsearch/bbsearch" "$d/bbsearch/"*.sh
tar -C "$d" --owner=0 --group=0 -czf "bbsearch-$v.tar.gz" bbsearch
rm -rf "$d"
echo "bbsearch-$v.tar.gz"
