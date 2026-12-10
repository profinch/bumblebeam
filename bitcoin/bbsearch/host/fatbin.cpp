// The kernels' fatbin (built by `make fatbin` with nvcc) linked into the program as bytes.
#ifdef _WIN32
#define BB_RO ".section .rdata,\"dr\"\n"
#define BB_END ".text\n"            // COFF has no .previous
#else
#define BB_RO ".section .rodata\n"
#define BB_END ".previous\n"
#endif
__asm__(BB_RO
        ".balign 16\n"
        ".global bb_fatbin\n"
        "bb_fatbin:\n"
        ".incbin \"kernel/build/kernel.fatbin\"\n"
        ".byte 0\n"
        BB_END);
