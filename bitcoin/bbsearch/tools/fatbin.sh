#!/bin/sh
# The release kernels: built with CUDA 11.8 in a container, so they load on any driver from 450.80 on (CUDA 12's need
# 525: many mining rigs run 470 or 510). Same speed as CUDA 12.0's (2.2 G/s on a 3090, 2026-12-09). Then Blackwell's
# own module with CUDA 12.8 (PTX compute_100, loaded only on compute 10.0+ cards with a 12.8+ driver: the others never
# see it). Needs docker.
# Out: kernel/build/kernel.fatbin, kernel/build/kernel-blackwell.fatbin
set -eu
cd "$(dirname "$0")/.."
quiet() { grep -v -e '^==' -e 'NVIDIA' -e '^$' -e 'icense' -e 'Container' -e 'WARNING' -e 'docs.nvidia' -e 'CUDA Version' -e 'Use the' || true; }
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/src -w /src nvidia/cuda:11.8.0-devel-ubuntu20.04 \
  sh -c 'rm -f kernel/build/kernel.fatbin && make fatbin' 2>&1 | quiet
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/src -w /src nvidia/cuda:12.8.1-devel-ubuntu22.04 \
  sh -c 'rm -f kernel/build/kernel-blackwell.fatbin && make fatbin-bw' 2>&1 | quiet
test -s kernel/build/kernel.fatbin
test -s kernel/build/kernel-blackwell.fatbin
