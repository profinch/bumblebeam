// The AMD build's kernels linked into the program as bytes: kernel/build/kernel.hsaco (`make hipco`: a bundle of code
// objects, one per gfx target), loaded by gpu.cpp through HIP's module API. There is no second module: bb_fatbin_bw is
// empty, so every card takes bb_fatbin.
#ifdef _WIN32
#define BB_RO ".section .rdata,\"dr\"\n"
#define BB_END ".text\n"
#else
#define BB_RO ".section .rodata\n"
#define BB_END ".previous\n"
#endif
__asm__(BB_RO
        ".balign 4096\n"
        ".global bb_fatbin\n"
        "bb_fatbin:\n"
        ".incbin \"kernel/build/kernel.hsaco\"\n"
        ".byte 0\n"
        ".balign 16\n"
        ".global bb_fatbin_bw\n"
        "bb_fatbin_bw:\n"
        ".global bb_fatbin_bw_end\n"
        "bb_fatbin_bw_end:\n"
        ".byte 0\n"
        BB_END);
