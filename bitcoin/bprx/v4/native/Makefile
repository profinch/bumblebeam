# macOS has no OpenSSL headers of its own: Homebrew's openssl@3
ifeq ($(shell uname -s),Darwin)
SSL := $(shell brew --prefix openssl@3)
CXXFLAGS += -std=c++17 -I$(SSL)/include
LDFLAGS += -L$(SSL)/lib
endif

chunkscan: chunkscan.cpp
	$(CXX) $(CXXFLAGS) -O3 -march=native -Wno-deprecated-declarations -o $@ $< $(LDFLAGS) -lcrypto -lpthread
