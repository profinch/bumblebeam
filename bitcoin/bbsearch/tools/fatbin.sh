#!/bin/sh
# The release kernels: built with CUDA 11.8 in a container, so they load on any driver from 450.80 on (CUDA 12's need
# 525: many mining rigs run 470 or 510). Same speed as CUDA 12.0's (2.2 G/s on a 3090, 2026-12-09). Needs docker.
# Out: kernel/build/kernel.fatbin
set -eu
cd "$(dirname "$0")/.."
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/src -w /src nvidia/cuda:11.8.0-devel-ubuntu20.04 \
  sh -c 'rm -f kernel/build/kernel.fatbin && make fatbin' 2>&1 | grep -v -e '^==' -e 'NVIDIA' -e '^$' -e 'icense' -e 'Container' -e 'WARNING' -e 'docs.nvidia' -e 'CUDA Version' -e 'Use the' || true
test -s kernel/build/kernel.fatbin
