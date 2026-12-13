// The kernels' fatbins linked into the program as bytes: kernel.fatbin (`make fatbin`, CUDA 11.8: every card, drivers
// from 450.80) and kernel-blackwell.fatbin (`make fatbin-bw`, CUDA 12.8+: PTX compute_100 for Blackwell, compute 10.0
// and newer, with the code tuned for it). An empty kernel-blackwell.fatbin is allowed: then every card runs the first.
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
        ".balign 16\n"
        ".global bb_fatbin_bw\n"
        "bb_fatbin_bw:\n"
        ".incbin \"kernel/build/kernel-blackwell.fatbin\"\n"
        ".global bb_fatbin_bw_end\n"
        "bb_fatbin_bw_end:\n"
        ".byte 0\n"
        BB_END);
