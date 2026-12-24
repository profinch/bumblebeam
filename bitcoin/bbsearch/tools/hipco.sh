#!/bin/sh
# The release kernels for AMD cards: a bundle of code objects (one per gfx target in the Makefile's HIP_ARCH) built
# with ROCm 7.2's hipcc in a container. The program loads them through AMD's HIP runtime (ROCm 6.x/7.x on Linux, the
# Radeon driver's amdhip64 on Windows); a card whose gfx target is not in the bundle says so and is not used.
# Needs docker. Out: kernel/build/kernel.hsaco
set -eu
cd "$(dirname "$0")/.."
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD":/src -w /src rocm/dev-ubuntu-24.04:7.2 \
  sh -c 'rm -f kernel/build/kernel.hsaco && make hipco' 2>&1 | grep -v -e '^$' || true
test -s kernel/build/kernel.hsaco
