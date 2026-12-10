# bbsearch: the BumbleBeam puzzle pool's native GPU client.
#   make fatbin          the kernels (needs nvcc: run where the CUDA toolkit is, e.g. the Linux build box);
#                        tools/fatbin.sh for a release: CUDA 11.8 in a container (drivers from 450.80 on)
#   make linux           ./bbsearch        (g++, OpenSSL's libcrypto.a; libcurl is opened at run time)
#   make windows         ./bbsearch.exe    (x86_64-w64-mingw32 cross compiler, no other libraries)
#   make test-linux / test-windows   bbsearch-test(.exe): --transport-pub for a local test stack (never released)
#   tools/release-linux.sh           the Linux release, built on Ubuntu 20.04 (glibc 2.31) in a container
# The program loads the NVIDIA driver at run time: users need only the driver, never the CUDA toolkit.
# The host builds take the fatbin as it is (order-only): `make fatbin` after a kernel change.

NVCC     ?= nvcc
HOSTCC   ?= $(shell command -v g++-12 >/dev/null 2>&1 && echo g++-12 || echo g++)
BATCH    ?= 960
MINB     ?= 2
# SASS for Pascal .. Hopper, PTX compute_75 for anything newer (the driver compiles it once and caches it)
GENCODE  ?= -gencode arch=compute_61,code=sm_61 -gencode arch=compute_70,code=sm_70 \
            -gencode arch=compute_75,code=sm_75 -gencode arch=compute_80,code=sm_80 \
            -gencode arch=compute_86,code=sm_86 -gencode arch=compute_89,code=sm_89 \
            -gencode arch=compute_90,code=sm_90 -gencode arch=compute_75,code=compute_75
VERSION  ?= 0.2.2

KSRC = kernel/search.cu kernel/field.cuh kernel/hash.cuh
HSRC = host/main.cpp host/gpu.cpp host/secp.cpp host/cudrv.cpp host/util.cpp host/pool.cpp host/seal.cpp host/fatbin.cpp
HDRS = $(wildcard host/*.hpp)
FATBIN = kernel/build/kernel.fatbin

hash: tools/gen_hash.py
	python3 tools/gen_hash.py > kernel/hash.cuh

fatbin: $(KSRC)
	mkdir -p kernel/build
	$(NVCC) -O3 -std=c++17 -ccbin $(HOSTCC) -fatbin $(GENCODE) -DBATCH=$(BATCH) -DMINB=$(MINB) -Xptxas -O3 -o $(FATBIN) kernel/search.cu

regs: $(KSRC)
	$(NVCC) -O3 -std=c++17 -ccbin $(HOSTCC) -cubin -arch=sm_86 -DBATCH=$(BATCH) -DMINB=$(MINB) -Xptxas -v -o /dev/null kernel/search.cu

CXXFLAGS = -O2 -std=c++17 -Wall -Wno-unused-function -Wno-deprecated-declarations -Ithird_party -DBBSEARCH_VERSION=\"$(VERSION)\"
LINUX_SRC = $(HSRC) host/net_curl.cpp host/seal_ossl.cpp
LINUX_LIBS = -Wl,-Bstatic -lcrypto -Wl,-Bdynamic -ldl -lpthread -static-libstdc++ -static-libgcc
MINGW ?= x86_64-w64-mingw32-g++-posix
WIN_SRC = $(HSRC) host/net_win.cpp host/seal_cng.cpp
WIN_LIBS = -static -lwinhttp -lbcrypt -ladvapi32

linux: bbsearch
bbsearch: $(LINUX_SRC) $(HDRS) | $(FATBIN)
	g++ $(CXXFLAGS) -o $@ $(LINUX_SRC) $(LINUX_LIBS)
test-linux: bbsearch-test
bbsearch-test: $(LINUX_SRC) $(HDRS) | $(FATBIN)
	g++ $(CXXFLAGS) -DBB_TEST -o $@ $(LINUX_SRC) $(LINUX_LIBS)

windows: bbsearch.exe
bbsearch.exe: $(WIN_SRC) $(HDRS) | $(FATBIN)
	$(MINGW) $(CXXFLAGS) -o $@ $(WIN_SRC) $(WIN_LIBS)
test-windows: bbsearch-test.exe
bbsearch-test.exe: $(WIN_SRC) $(HDRS) | $(FATBIN)
	$(MINGW) $(CXXFLAGS) -DBB_TEST -o $@ $(WIN_SRC) $(WIN_LIBS)

clean:
	rm -f bbsearch bbsearch.exe bbsearch-test bbsearch-test.exe

.PHONY: hash fatbin regs linux windows test-linux test-windows clean
