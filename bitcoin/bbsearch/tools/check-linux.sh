#!/bin/sh
# Checks a Linux build of bbsearch for release: no glibc symbol newer than 2.25 (built on Ubuntu 20.04, it runs on
# RHEL 8, Debian 10 and HiveOS too: a symbol of 2.26..2.31 would slip in unseen), and no
# library the target may lack (libcrypto and libstdc++ are linked in, libcurl is opened at run time).
set -eu
b=${1:-bbsearch}
max=$(objdump -T "$b" | grep -o 'GLIBC_[0-9.]*' | sort -V | tail -1)
echo "newest glibc symbol: $max"
case "$max" in GLIBC_2.[0-9]|GLIBC_2.1[0-9]|GLIBC_2.2[0-5]) ;; *) echo "too new for glibc 2.25" >&2; exit 1 ;; esac
if objdump -p "$b" | grep NEEDED | grep -E 'libcrypto|libcurl|libstdc|libgcc_s'; then echo "a library that should not be needed" >&2; exit 1; fi
objdump -p "$b" | grep NEEDED
