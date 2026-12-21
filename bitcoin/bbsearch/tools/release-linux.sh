#!/bin/sh
# The Linux release: built on Ubuntu 20.04 and kept to glibc 2.25 symbols so it runs on RHEL 8, Debian 10 and later, with
# libcrypto and libstdc++ linked in. The fatbins must be built already (tools/fatbin.sh). Needs docker.
# Out: ./bbsearch and the processor build ./bbsearch-cpu (both checked: no glibc symbol newer than 2.25, no
# libcrypto/libcurl/libstdc++ needed).
set -eu
cd "$(dirname "$0")/.."
test -s kernel/build/kernel.fatbin || { echo "no (or an empty) kernel/build/kernel.fatbin: tools/fatbin.sh first" >&2; exit 1; }
test -s kernel/build/kernel-blackwell.fatbin || { echo "no (or an empty) kernel/build/kernel-blackwell.fatbin: tools/fatbin.sh first" >&2; exit 1; }
docker run --rm --platform linux/amd64 -v "$PWD":/src -w /src -u 0 ubuntu:20.04 sh -c '
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null && apt-get install -y -qq g++ make libssl-dev software-properties-common >/dev/null
  # gcc 12 for the processor build (the toolchain PPA): gcc 9 makes its search ~10% slower; the glibc stays 20.04'"'"'s
  add-apt-repository -y ppa:ubuntu-toolchain-r/test >/dev/null && apt-get install -y -qq g++-12 >/dev/null
  rm -rf bbsearch bbsearch-cpu build/cpu-linux && make linux && make cpu-linux CPU_CXX=g++-12
  chown -R '"$(id -u):$(id -g)"' bbsearch bbsearch-cpu build'
tools/check-linux.sh bbsearch
tools/check-linux.sh bbsearch-cpu
