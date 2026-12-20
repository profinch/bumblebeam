# bbsearch: the BumbleBeam puzzle pool's native GPU client.
#   make fatbin          the kernels (needs nvcc: run where the CUDA toolkit is, e.g. the Linux build box);
#                        tools/fatbin.sh for a release: CUDA 11.8 in a container (drivers from 450.80 on), and
#                        CUDA 12.8 for Blackwell's own module (make fatbin-bw; make fatbin-none without one)
#   make linux           ./bbsearch        (g++, OpenSSL's libcrypto.a; libcurl is opened at run time)
#   make windows         ./bbsearch.exe    (x86_64-w64-mingw32 cross compiler, no other libraries)
#   make mac             ./bbsearch-mac    (macOS on Apple silicon: Metal, CryptoKit, the system's libcurl; needs only
#                        Xcode's command line tools: the kernels are compiled at run time, no Metal toolchain)
#   make test-linux / test-windows   bbsearch-test(.exe): --transport-pub for a local test stack (never released)
#   tools/release-linux.sh           the Linux release, built on Ubuntu 20.04 in a container (glibc 2.25 symbols at most)
# The program loads the NVIDIA driver at run time: users need only the driver, never the CUDA toolkit. The Mac build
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
VERSION  ?= 0.3.4

KSRC = kernel/search.cu kernel/field.cuh kernel/hash.cuh
HSRC = host/main.cpp host/gpu.cpp host/gpu_common.cpp host/secp.cpp host/cudrv.cpp host/util.cpp host/pool.cpp host/seal.cpp host/fatbin.cpp
HDRS = $(wildcard host/*.hpp)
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

# a missing fatbin: say how to get it (these rules never build one)
$(FATBIN):
	@echo "no $@: make fatbin (nvcc), or tools/fatbin.sh (docker) for a release" >&2; exit 1
$(FATBIN_BW):
	@echo "no $@: make fatbin-bw (nvcc 12.8+), tools/fatbin.sh, or make fatbin-none to build without it" >&2; exit 1

regs: $(KSRC)
	$(NVCC) -O3 -std=c++17 -ccbin $(HOSTCC) -cubin -arch=sm_86 -DBATCH=$(BATCH) -DMINB=$(MINB) -Xptxas -v -o /dev/null kernel/search.cu

CXXFLAGS = -O2 -std=c++17 -Wall -Wno-unused-function -Wno-deprecated-declarations -Ithird_party -DBBSEARCH_VERSION=\"$(VERSION)\"
LINUX_SRC = $(HSRC) host/net_curl.cpp host/seal_ossl.cpp
LINUX_LIBS = -Wl,-Bstatic -lcrypto -Wl,-Bdynamic -ldl -lpthread -static-libstdc++ -static-libgcc
MINGW ?= x86_64-w64-mingw32-g++-posix
WIN_SRC = $(HSRC) host/net_win.cpp host/seal_cng.cpp
WIN_LIBS = -static -lwinhttp -lbcrypt -ladvapi32

linux: bbsearch
bbsearch: $(LINUX_SRC) $(HDRS) $(FATBIN) $(FATBIN_BW)
	g++ $(CXXFLAGS) -o $@ $(LINUX_SRC) $(LINUX_LIBS)
test-linux: bbsearch-test
bbsearch-test: $(LINUX_SRC) $(HDRS) $(FATBIN) $(FATBIN_BW)
	g++ $(CXXFLAGS) -DBB_TEST -o $@ $(LINUX_SRC) $(LINUX_LIBS)

windows: bbsearch.exe
bbsearch.exe: $(WIN_SRC) $(HDRS) $(FATBIN) $(FATBIN_BW)
	$(MINGW) $(CXXFLAGS) -o $@ $(WIN_SRC) $(WIN_LIBS)
test-windows: bbsearch-test.exe
bbsearch-test.exe: $(WIN_SRC) $(HDRS) $(FATBIN) $(FATBIN_BW)
	$(MINGW) $(CXXFLAGS) -DBB_TEST -o $@ $(WIN_SRC) $(WIN_LIBS)

# macOS: the CUDA parts (gpu.cpp, cudrv.cpp, fatbin.cpp) give way to gpu_metal.mm and the Metal source; the seal is
# CryptoKit's (seal_ck.swift: the system's crypto, no OpenSSL); HTTPS the system's libcurl
MAC_ARCH ?= arm64
MAC_MIN  ?= 12.0
MAC_TARGET = $(MAC_ARCH)-apple-macos$(MAC_MIN)
MAC_SRC  = $(filter-out host/gpu.cpp host/cudrv.cpp host/fatbin.cpp,$(HSRC)) host/net_curl.cpp host/seal_apple.cpp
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

# The processor build (BB_CPU): host/gpu_cpu.cpp in place of the GPU back ends, no CUDA or Metal. Its hashes come in
# three builds of one code (host/cpu/): plain (SSE2 / NEON), AVX2, and SHA-256 with the SHA extensions; the program
# picks the best the processor has. -O3 for the search code. On Windows the AVX2 file's aligned moves are made
# unaligned (-muse-unaligned-vector-move): mingw does not align the stack for 32-byte spills. CPU_CXX is the Linux
# compiler: the release takes g++-12 (gcc 9, 11 and 13.1 on Ubuntu 20.04 made the search 5-10% slower on a 5900X).
CPU_SRC  = host/main.cpp host/gpu_cpu.cpp host/gpu_common.cpp host/secp.cpp host/util.cpp host/pool.cpp host/seal.cpp host/cpu/hash.cpp
CPU_HDRS = $(HDRS) $(wildcard host/cpu/*.hpp)
CPU_CXX ?= g++
CPU_FLAGS = $(CXXFLAGS) -O3 -DBB_CPU -Wno-psabi

# the hash objects of each x86 target; mingw (and its unaligned AVX2 moves) for the Windows ones
CPU_X86_OBJ = build/cpu-$(1)/hash_avx2.o build/cpu-$(1)/hash_shani.o
build/cpu-linux/%.o: OBJCC = $(CPU_CXX)
build/cpu-win/%.o: OBJCC = $(MINGW)
build/cpu-win/%.o: CPU_AVX2_EXTRA = -Wa,-muse-unaligned-vector-move
build/cpu-%/hash_avx2.o: host/cpu/hash_avx2.cpp $(CPU_HDRS)
	mkdir -p $(dir $@)
	$(OBJCC) $(CPU_FLAGS) -mavx2 $(CPU_AVX2_EXTRA) -c -o $@ $<
build/cpu-%/hash_shani.o: host/cpu/hash_shani.cpp $(CPU_HDRS)
	mkdir -p $(dir $@)
	$(OBJCC) $(CPU_FLAGS) -msha -msse4.1 -c -o $@ $<

CPU_LINUX = $(CPU_SRC) host/net_curl.cpp host/seal_ossl.cpp $(call CPU_X86_OBJ,linux)
cpu-linux: bbsearch-cpu
bbsearch-cpu: $(CPU_LINUX) $(CPU_HDRS)
	$(CPU_CXX) $(CPU_FLAGS) -o $@ $(CPU_LINUX) $(LINUX_LIBS)
test-cpu-linux: bbsearch-cpu-test
bbsearch-cpu-test: $(CPU_LINUX) $(CPU_HDRS)
	$(CPU_CXX) $(CPU_FLAGS) -DBB_TEST -o $@ $(CPU_LINUX) $(LINUX_LIBS)

CPU_WIN = $(CPU_SRC) host/net_win.cpp host/seal_cng.cpp $(call CPU_X86_OBJ,win)
cpu-windows: bbsearch-cpu.exe
bbsearch-cpu.exe: $(CPU_WIN) $(CPU_HDRS)
	$(MINGW) $(CPU_FLAGS) -o $@ $(CPU_WIN) $(WIN_LIBS)

# Linux on ARM64 (a Raspberry Pi 4/5, a Graviton server): plain hashes on NEON; ARM_CC a cross compiler or g++ there
ARM_CC ?= aarch64-linux-gnu-g++
CPU_ARM = $(CPU_SRC) host/net_curl.cpp host/seal_ossl.cpp
cpu-linux-arm64: bbsearch-cpu-arm64
bbsearch-cpu-arm64: $(CPU_ARM) $(CPU_HDRS)
	$(ARM_CC) $(CPU_FLAGS) -o $@ $(CPU_ARM) $(LINUX_LIBS)

# macOS (Apple silicon), on a Mac: the processor build with CryptoKit's seal and the system's libcurl
CPU_MAC = $(CPU_SRC) host/net_curl.cpp host/seal_apple.cpp kernel/build/seal_ck.o
cpu-mac: bbsearch-cpu-mac
bbsearch-cpu-mac: $(CPU_MAC) $(CPU_HDRS)
	clang++ $(CPU_FLAGS) -target $(MAC_TARGET) -o $@ $(CPU_MAC) $(MAC_SYS_LIBS)
test-cpu-mac: bbsearch-cpu-mac-test
bbsearch-cpu-mac-test: $(CPU_MAC) $(CPU_HDRS)
	clang++ $(CPU_FLAGS) -DBB_TEST -target $(MAC_TARGET) -o $@ $(CPU_MAC) $(MAC_SYS_LIBS)

# the processor build's own tests: field and hashes against the host's reference, every hash build this processor runs
# the x86 hash builds only on an x86-64 machine (an ARM box or a Mac runs the plain one)
CPU_TEST = tests/cpu_test.cpp host/secp.cpp host/util.cpp host/cpu/hash.cpp $(if $(filter x86_64,$(shell uname -m)),$(call CPU_X86_OBJ,linux))
cpu-test: $(CPU_TEST) $(CPU_HDRS) tests/cpu_ref.hpp
	mkdir -p build
	$(CPU_CXX) $(CPU_FLAGS) -Ihost -o build/cpu_test $(CPU_TEST) -lpthread
	./build/cpu_test
# the BMI2/ADX field alone (a processor with both only)
cpu-test-adx: tests/cpu_test_adx.cpp tests/cpu_ref.hpp host/cpu/field_adx.hpp host/cpu/field_common.hpp host/util.cpp
	mkdir -p build
	$(CPU_CXX) $(CPU_FLAGS) -mbmi2 -madx -Ihost -o build/cpu_test_adx tests/cpu_test_adx.cpp host/util.cpp
	./build/cpu_test_adx

clean:
	rm -f bbsearch bbsearch.exe bbsearch-test bbsearch-test.exe bbsearch-mac bbsearch-mac-test
	rm -f bbsearch-cpu bbsearch-cpu.exe bbsearch-cpu-test bbsearch-cpu-arm64 bbsearch-cpu-mac bbsearch-cpu-mac-test
	rm -rf build

.PHONY: cpu-test-adx cpu-linux cpu-windows cpu-linux-arm64 cpu-mac test-cpu-linux test-cpu-mac cpu-test hash fatbin fatbin-bw fatbin-none regs linux windows test-linux test-windows mac test-mac metalsrc clean
