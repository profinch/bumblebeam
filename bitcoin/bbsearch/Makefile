# bbsearch: the BumbleBeam puzzle pool's native client. One program for the cards and the processor (--cpu).
#   make fatbin          the kernels (needs nvcc: run where the CUDA toolkit is, e.g. the Linux build box);
#                        tools/fatbin.sh for a release: CUDA 11.8 in a container (drivers from 450.80 on), and
#                        CUDA 12.8 for Blackwell's own module (make fatbin-bw; make fatbin-none without one)
#   make linux           ./bbsearch        (g++, OpenSSL's libcrypto.a; libcurl is opened at run time)
#   make windows         ./bbsearch.exe    (x86_64-w64-mingw32 cross compiler, no other libraries)
#   make mac             ./bbsearch-mac    (macOS on Apple silicon: Metal, CryptoKit, the system's libcurl; needs only
#                        Xcode's command line tools: the kernels are compiled at run time, no Metal toolchain)
#   make hipco           the AMD kernels (needs hipcc: ROCm 7.1+), a code object bundle for HIP_ARCH (tools/hipco.sh
#                        in a container for a release; make hipco-none for a build without AMD kernels)
#   make linux-nogpu     ./bbsearch-nogpu  (the processor only: no CUDA toolkit or fatbins needed to build it)
#   make linux-arm64     ./bbsearch-arm64  (Linux on ARM64, the processor only: a Raspberry Pi 4/5, a Graviton server)
#   make test-linux / test-windows   bbsearch-test(.exe): --transport-pub for a local test stack (never released)
#   tools/release-linux.sh           the Linux release, built on Ubuntu 20.04 in a container (glibc 2.25 symbols at most)
# The program loads the NVIDIA driver and AMD's HIP runtime at run time (either may be missing): users need only the
# driver (an AMD card on Linux: ROCm's runtime), never the CUDA toolkit or the HIP SDK. The Mac build
# needs no CUDA: its kernels are kernel/search.metal, compiled by the system's Metal framework at the first start.
# The host builds link the fatbins in and are redone when one is newer; they never run nvcc themselves: `make fatbin
# fatbin-bw` (or tools/fatbin.sh) after a kernel change.

NVCC     ?= nvcc
HOSTCC   ?= $(shell command -v g++-12 >/dev/null 2>&1 && echo g++-12 || echo g++)
BATCH    ?= 960
MINB     ?= 2
# SASS for Pascal .. Hopper, PTX compute_75 for anything newer (the driver compiles it once and caches it)
GENCODE  ?= -gencode arch=compute_61,code=sm_61 -gencode arch=compute_70,code=sm_70 \
            -gencode arch=compute_75,code=sm_75 -gencode arch=compute_80,code=sm_80 \
            -gencode arch=compute_86,code=sm_86 -gencode arch=compute_89,code=sm_89 \
            -gencode arch=compute_90,code=sm_90 -gencode arch=compute_75,code=compute_75
VERSION  ?= 0.4.2

KSRC = kernel/search.cu kernel/field.cuh kernel/hash.cuh
# COMMON: every build; HSRC: with the card back end (NVIDIA and AMD). The processor's back end (gpu_cpu.cpp, cpu/) is in every one
COMMON = host/main.cpp host/bprx.cpp host/gpu_common.cpp host/gpu_cpu.cpp host/cpu/hash.cpp host/cpu/hash_arm.cpp host/secp.cpp host/util.cpp host/term.cpp host/pool.cpp host/seal.cpp host/nvml.cpp
HSRC = $(COMMON) host/gpu.cpp host/cudrv.cpp host/hipdrv.cpp host/fatbin.cpp host/fatbin_hip.cpp
HDRS = $(wildcard host/*.hpp host/cpu/*.hpp)
FATBIN = kernel/build/kernel.fatbin
# Blackwell's own module: PTX compute_100 (any compute 10.0+ card; the driver compiles it once), the code chosen for
# that architecture by __CUDA_ARCH__ (plain adds in the hashes: +2% on an RTX 5090). Needs nvcc 12.8+;
# `make fatbin-none` writes it empty for a build without one (then Blackwell cards run kernel.fatbin's PTX)
FATBIN_BW = kernel/build/kernel-blackwell.fatbin
GENCODE_BW ?= -gencode arch=compute_100,code=compute_100

hash: tools/gen_hash.py
	python3 tools/gen_hash.py > kernel/hash.cuh
	python3 tools/gen_hash.py --metal > kernel/hash.metal.h

fatbin: $(KSRC)
	mkdir -p kernel/build
	$(NVCC) -O3 -std=c++17 -ccbin $(HOSTCC) -fatbin $(GENCODE) -DBATCH=$(BATCH) -DMINB=$(MINB) -Xptxas -O3 -o $(FATBIN) kernel/search.cu

fatbin-bw: $(KSRC)
	mkdir -p kernel/build
	$(NVCC) -O3 -std=c++17 -ccbin $(HOSTCC) -fatbin $(GENCODE_BW) -DBATCH=$(BATCH) -DMINB=$(MINB) -Xptxas -O3 -o $(FATBIN_BW) kernel/search.cu

fatbin-none:
	mkdir -p kernel/build
	: > $(FATBIN_BW)

# AMD: one code object per gfx target in a bundle, loaded through HIP's module API (host/hipdrv.cpp). RDNA2 (gfx1030
# RX 6800-6950, gfx1031 RX 6700, gfx1032 RX 6600, gfx1034 RX 6500), RDNA3 (gfx1100/1101/1102 RX 7000, gfx1103 the
# 780M), RDNA 3.5 (gfx1150/1151 the 890M and Strix Halo), RDNA4 (gfx1200/1201 RX 9000); all wave32. GCN and CDNA
# (wave64) are not built: the walk hangs at wave64 (2026-12-24, gfx1100 with -mwavefrontsize64)
HIPCC    ?= hipcc
ROCM     ?= /opt/rocm
HIP_ARCH ?= gfx1030 gfx1031 gfx1032 gfx1034 gfx1100 gfx1101 gfx1102 gfx1103 gfx1150 gfx1151 gfx1200 gfx1201
HSACO = kernel/build/kernel.hsaco
hipco: $(KSRC)
	mkdir -p kernel/build
	$(HIPCC) -x hip -O3 -std=c++17 --genco $(foreach a,$(HIP_ARCH),--offload-arch=$(a)) -DBATCH=$(BATCH) -o $(HSACO) kernel/search.cu
$(HSACO):
	@echo "no $@: make hipco (hipcc, ROCm 7.1+), tools/hipco.sh (docker), or make hipco-none to build without AMD kernels" >&2; exit 1
hipco-none:
	mkdir -p kernel/build
	: > $(HSACO)

# a missing fatbin: say how to get it (these rules never build one)
$(FATBIN):
	@echo "no $@: make fatbin (nvcc), or tools/fatbin.sh (docker) for a release" >&2; exit 1
$(FATBIN_BW):
	@echo "no $@: make fatbin-bw (nvcc 12.8+), tools/fatbin.sh, or make fatbin-none to build without it" >&2; exit 1

regs: $(KSRC)
	$(NVCC) -O3 -std=c++17 -ccbin $(HOSTCC) -cubin -arch=sm_86 -DBATCH=$(BATCH) -DMINB=$(MINB) -Xptxas -v -o /dev/null kernel/search.cu

# -O3 for the processor's search. CXX is the Linux compiler: the release takes g++-12 (gcc 9, 11 and 13.1 on Ubuntu
# 20.04 made the processor's search 5-10% slower on a 5900X)
CXX = g++
CXXFLAGS = -O3 -std=c++17 -Wall -Wno-unused-function -Wno-deprecated-declarations -Wno-psabi -Ithird_party -DBBSEARCH_VERSION=\"$(VERSION)\"
LINUX_NET = host/net_curl.cpp host/seal_ossl.cpp
LINUX_LIBS = -Wl,-Bstatic -lcrypto -Wl,-Bdynamic -ldl -lpthread -static-libstdc++ -static-libgcc
MINGW ?= x86_64-w64-mingw32-g++-posix
WIN_SRC = $(HSRC) host/net_win.cpp host/seal_cng.cpp
WIN_LIBS = -static -lwinhttp -lbcrypt -ladvapi32

# The processor's hashes come in three builds of one code (host/cpu/): plain (SSE2 / NEON), AVX2, and SHA-256 with the
# SHA extensions; the program picks the best the processor has. The two x86 ones are objects of their own flags. On
# Windows the AVX2 file's aligned moves are made unaligned (-muse-unaligned-vector-move): mingw does not align the
# stack for 32-byte spills.
X86_OBJ = build/$(1)/hash_avx2.o build/$(1)/hash_shani.o
build/linux/%.o: OBJCC = $(CXX)
build/win/%.o: OBJCC = $(MINGW)
build/win/%.o: AVX2_EXTRA = -Wa,-muse-unaligned-vector-move
build/%/hash_avx2.o: host/cpu/hash_avx2.cpp $(HDRS)
	mkdir -p $(dir $@)
	$(OBJCC) $(CXXFLAGS) -mavx2 $(AVX2_EXTRA) -c -o $@ $<
build/%/hash_shani.o: host/cpu/hash_shani.cpp $(HDRS)
	mkdir -p $(dir $@)
	$(OBJCC) $(CXXFLAGS) -msha -msse4.1 -c -o $@ $<

LINUX_SRC = $(HSRC) $(LINUX_NET) $(call X86_OBJ,linux)
linux: bbsearch
bbsearch: $(LINUX_SRC) $(HDRS) $(FATBIN) $(FATBIN_BW) $(HSACO)
	$(CXX) $(CXXFLAGS) -o $@ $(LINUX_SRC) $(LINUX_LIBS)
test-linux: bbsearch-test
bbsearch-test: $(LINUX_SRC) $(HDRS) $(FATBIN) $(FATBIN_BW) $(HSACO)
	$(CXX) $(CXXFLAGS) -DBB_TEST -o $@ $(LINUX_SRC) $(LINUX_LIBS)

# the field against exact integers on an AMD card (tests/field_test.py)
field-test-hip: tests/field_test.cu kernel/field.cuh
	mkdir -p build
	$(HIPCC) -x hip -O3 -std=c++17 --offload-arch=$(word 1,$(FIELD_ARCH)) -o build/field_test_hip tests/field_test.cu
FIELD_ARCH ?= gfx1100

# Linux without the CUDA back end (gpu_none.cpp): x86-64, and ARM64 (NEON hashes; ARM_CC a cross compiler, or g++ there)
NOGPU_SRC = $(COMMON) host/gpu_none.cpp $(LINUX_NET)
linux-nogpu: bbsearch-nogpu
bbsearch-nogpu: $(NOGPU_SRC) $(call X86_OBJ,linux) $(HDRS)
	$(CXX) $(CXXFLAGS) -o $@ $(NOGPU_SRC) $(call X86_OBJ,linux) $(LINUX_LIBS)
test-linux-nogpu: bbsearch-nogpu-test
bbsearch-nogpu-test: $(NOGPU_SRC) $(call X86_OBJ,linux) $(HDRS)
	$(CXX) $(CXXFLAGS) -DBB_TEST -o $@ $(NOGPU_SRC) $(call X86_OBJ,linux) $(LINUX_LIBS)
ARM_CC ?= aarch64-linux-gnu-g++
linux-arm64: bbsearch-arm64
bbsearch-arm64: $(NOGPU_SRC) $(HDRS)
	$(ARM_CC) $(CXXFLAGS) -o $@ $(NOGPU_SRC) $(LINUX_LIBS)

windows: bbsearch.exe
bbsearch.exe: $(WIN_SRC) $(call X86_OBJ,win) $(HDRS) $(FATBIN) $(FATBIN_BW) $(HSACO)
	$(MINGW) $(CXXFLAGS) -o $@ $(WIN_SRC) $(call X86_OBJ,win) $(WIN_LIBS)
test-windows: bbsearch-test.exe
bbsearch-test.exe: $(WIN_SRC) $(call X86_OBJ,win) $(HDRS) $(FATBIN) $(FATBIN_BW) $(HSACO)
	$(MINGW) $(CXXFLAGS) -DBB_TEST -o $@ $(WIN_SRC) $(call X86_OBJ,win) $(WIN_LIBS)

# macOS: the CUDA parts (gpu.cpp, cudrv.cpp, fatbin.cpp) give way to gpu_metal.mm and the Metal source; the seal is
# CryptoKit's (seal_ck.swift: the system's crypto, no OpenSSL); HTTPS the system's libcurl
MAC_ARCH ?= arm64
MAC_MIN  ?= 12.0
MAC_TARGET = $(MAC_ARCH)-apple-macos$(MAC_MIN)
MAC_SRC  = $(COMMON) host/net_curl.cpp host/seal_apple.cpp
MAC_FLAGS = $(CXXFLAGS) -target $(MAC_TARGET)
MAC_SYS_LIBS = -framework Foundation -framework IOKit -framework CoreFoundation -framework CryptoKit \
           -L$(shell xcrun --show-sdk-path)/usr/lib/swift -L$(dir $(shell xcrun -f swiftc))../lib/swift/macosx -Wl,-rpath,/usr/lib/swift
MAC_LIBS = -framework Metal $(MAC_SYS_LIBS)
METALSRC = kernel/build/search.metal.src

# search.metal with its two headers inlined: the one text the program compiles at run time
$(METALSRC): kernel/search.metal kernel/field.metal.h kernel/hash.metal.h
	mkdir -p kernel/build
	python3 -c 'import re,sys; s=open("kernel/search.metal").read(); print(re.sub(r"#include \"(\S+\.metal\.h)\"", lambda m: open("kernel/"+m.group(1)).read(), s))' > $@
metalsrc: $(METALSRC)

kernel/build/seal_ck.o: host/seal_ck.swift
	mkdir -p kernel/build
	swiftc -O -parse-as-library -target $(MAC_TARGET) -emit-object -o $@ $<

mac: bbsearch-mac
bbsearch-mac: $(MAC_SRC) host/gpu_metal.mm $(HDRS) $(METALSRC) kernel/build/seal_ck.o
	clang++ $(MAC_FLAGS) -fobjc-arc -o $@ $(filter %.cpp,$(MAC_SRC)) -x objective-c++ host/gpu_metal.mm -x none kernel/build/seal_ck.o $(MAC_LIBS)
test-mac: bbsearch-mac-test
bbsearch-mac-test: $(MAC_SRC) host/gpu_metal.mm $(HDRS) $(METALSRC) kernel/build/seal_ck.o
	clang++ $(MAC_FLAGS) -DBB_TEST -fobjc-arc -o $@ $(filter %.cpp,$(MAC_SRC)) -x objective-c++ host/gpu_metal.mm -x none kernel/build/seal_ck.o $(MAC_LIBS)

# the processor's own tests: field and hashes against the host's reference, every hash build this processor runs
# the x86 hash builds only on an x86-64 machine (an ARM box or a Mac runs the plain one and hash_arm.cpp's)
CPU_TEST = tests/cpu_test.cpp host/secp.cpp host/util.cpp host/cpu/hash.cpp host/cpu/hash_arm.cpp $(if $(filter x86_64,$(shell uname -m)),$(call X86_OBJ,linux))
cpu-test: $(CPU_TEST) $(HDRS) tests/cpu_ref.hpp
	mkdir -p build
	$(CXX) $(CXXFLAGS) -Ihost -o build/cpu_test $(CPU_TEST) -lpthread
	./build/cpu_test
# the processor's search itself through the Gpu interface, every key of its ranges planted (tests/cpu_walk_test.cpp);
# BBSEARCH_FIELD and BBSEARCH_HASH choose the code under test, WALK_SOAK the seconds of random searches
WALK_TEST = tests/cpu_walk_test.cpp host/bprx.cpp host/gpu_cpu.cpp host/gpu_common.cpp host/gpu_none.cpp host/secp.cpp host/util.cpp host/cpu/hash.cpp host/cpu/hash_arm.cpp $(if $(filter x86_64,$(shell uname -m)),$(call X86_OBJ,linux))
WALK_SOAK ?= 5
cpu-walk-test: $(WALK_TEST) $(HDRS)
	mkdir -p build
	$(CXX) $(CXXFLAGS) -Ihost -o build/cpu_walk_test $(WALK_TEST) -lpthread
	./build/cpu_walk_test 0 $(WALK_SOAK)
# BPRX leaves, nodes and paths against the spec's test vector (#26, chunks 0..3), counted by the host's reference
bprx-test: tests/bprx_test.cpp host/bprx.cpp host/bprx.hpp host/secp.cpp host/util.cpp
	mkdir -p build
	$(CXX) $(CXXFLAGS) -Ihost -o build/bprx_test tests/bprx_test.cpp host/bprx.cpp host/secp.cpp host/util.cpp -lpthread
	./build/bprx_test
# the BMI2/ADX field alone (a processor with both only)
cpu-test-adx: tests/cpu_test_adx.cpp tests/cpu_ref.hpp host/cpu/field_adx.hpp host/cpu/field_common.hpp host/util.cpp
	mkdir -p build
	$(CXX) $(CXXFLAGS) -mbmi2 -madx -Ihost -o build/cpu_test_adx tests/cpu_test_adx.cpp host/util.cpp
	./build/cpu_test_adx

clean:
	rm -f bbsearch bbsearch.exe bbsearch-test bbsearch-test.exe bbsearch-mac bbsearch-mac-test
	rm -f bbsearch-nogpu bbsearch-nogpu-test bbsearch-arm64 winrun.exe
	rm -rf build

.PHONY: bprx-test hipco hipco-none field-test-hip cpu-test cpu-walk-test cpu-test-adx linux-nogpu test-linux-nogpu linux-arm64 hash fatbin fatbin-bw fatbin-none regs linux windows test-linux test-windows mac test-mac metalsrc clean
