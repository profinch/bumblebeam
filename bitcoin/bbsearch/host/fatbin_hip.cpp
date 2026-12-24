// The AMD kernels linked into the program as bytes: kernel/build/kernel.hsaco (`make hipco`: a bundle of code objects,
// one per gfx target), loaded by gpu.cpp through HIP's module API for an AMD card. NVIDIA's are fatbin.cpp's.
#ifdef _WIN32
#define BB_RO ".section .rdata,\"dr\"\n"
#define BB_END ".text\n"
#else
#define BB_RO ".section .rodata\n"
#define BB_END ".previous\n"
#endif
__asm__(BB_RO
        ".balign 4096\n"
        ".global bb_hsaco\n"
        "bb_hsaco:\n"
        ".incbin \"kernel/build/kernel.hsaco\"\n"
        ".global bb_hsaco_end\n"
        "bb_hsaco_end:\n"
        ".byte 0\n"
        BB_END);
