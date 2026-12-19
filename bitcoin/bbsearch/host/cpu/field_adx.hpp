// The CPU search's field on x86-64 processors with BMI2 and ADX (Intel since Broadwell, AMD since Zen): p on four
// 64-bit limbs, the product by MULX with two carry chains (ADCX / ADOX) in inline assembly. Values are kept below
// 2^256 but not always below p ("weak"); normalize() gives the one below p. Only built into the file compiled with
// -mbmi2 -madx (walker_adx.cpp), run only when the processor has both (cpuh::has_adx()).
#pragma once
#include <stdint.h>

namespace fadx {

struct Fe { uint64_t d[4]; };

static const uint64_t C = 0x1000003D1ULL;               // 2^256 mod p

static inline Fe from64(const uint64_t d[4]) { Fe r; r.d[0] = d[0]; r.d[1] = d[1]; r.d[2] = d[2]; r.d[3] = d[3]; return r; }

// r = a * b mod p (weak): the 512-bit product, then its upper half times C folded in twice
static inline void mul(Fe &r, const Fe &a, const Fe &b) {
    uint64_t t0, t1, t2, t3, t4, t5, t6, t7;
    // the product, row by row: row 0 plain, rows 1..3 with ADOX for the low halves and ADCX for the high
    __asm__(
        // row 0: rdx = b0
        "movq 0(%[b]), %%rdx\n\t"
        "mulx 0(%[a]), %[t0], %[t1]\n\t"
        "mulx 8(%[a]), %%rax, %[t2]\n\t"
        "addq %%rax, %[t1]\n\t"
        "mulx 16(%[a]), %%rax, %[t3]\n\t"
        "adcq %%rax, %[t2]\n\t"
        "mulx 24(%[a]), %%rax, %[t4]\n\t"
        "adcq %%rax, %[t3]\n\t"
        "adcq $0, %[t4]\n\t"
        // row 1: rdx = b1, into t1..t5
        "movq 8(%[b]), %%rdx\n\t"
        "xorl %k[t5], %k[t5]\n\t"                       // t5 = 0, both flags clear
        "mulx 0(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t1]\n\t"
        "adcx %%rcx, %[t2]\n\t"
        "mulx 8(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t2]\n\t"
        "adcx %%rcx, %[t3]\n\t"
        "mulx 16(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t3]\n\t"
        "adcx %%rcx, %[t4]\n\t"
        "mulx 24(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t4]\n\t"
        "adcx %%rcx, %[t5]\n\t"
        "movl $0, %%eax\n\t"
        "adox %%rax, %[t5]\n\t"
        // row 2: rdx = b2, into t2..t6
        "movq 16(%[b]), %%rdx\n\t"
        "xorl %k[t6], %k[t6]\n\t"
        "mulx 0(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t2]\n\t"
        "adcx %%rcx, %[t3]\n\t"
        "mulx 8(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t3]\n\t"
        "adcx %%rcx, %[t4]\n\t"
        "mulx 16(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t4]\n\t"
        "adcx %%rcx, %[t5]\n\t"
        "mulx 24(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t5]\n\t"
        "adcx %%rcx, %[t6]\n\t"
        "movl $0, %%eax\n\t"
        "adox %%rax, %[t6]\n\t"
        // row 3: rdx = b3, into t3..t7
        "movq 24(%[b]), %%rdx\n\t"
        "xorl %k[t7], %k[t7]\n\t"
        "mulx 0(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t3]\n\t"
        "adcx %%rcx, %[t4]\n\t"
        "mulx 8(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t4]\n\t"
        "adcx %%rcx, %[t5]\n\t"
        "mulx 16(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t5]\n\t"
        "adcx %%rcx, %[t6]\n\t"
        "mulx 24(%[a]), %%rax, %%rcx\n\t"
        "adox %%rax, %[t6]\n\t"
        "adcx %%rcx, %[t7]\n\t"
        "movl $0, %%eax\n\t"
        "adox %%rax, %[t7]\n\t"
        // the reduction: t0..t3 += C * t4..t7 (two chains again), the carry limb t4' then folded once more
        "movq %[c], %%rdx\n\t"
        "xorl %%eax, %%eax\n\t"
        "mulx %[t4], %%rax, %%rcx\n\t"
        "adox %%rax, %[t0]\n\t"
        "adcx %%rcx, %[t1]\n\t"
        "mulx %[t5], %%rax, %%rcx\n\t"
        "adox %%rax, %[t1]\n\t"
        "adcx %%rcx, %[t2]\n\t"
        "mulx %[t6], %%rax, %%rcx\n\t"
        "adox %%rax, %[t2]\n\t"
        "adcx %%rcx, %[t3]\n\t"
        "mulx %[t7], %%rax, %[t4]\n\t"                   // t4 = the high half of C * t7
        "adox %%rax, %[t3]\n\t"
        "movl $0, %%eax\n\t"
        "adcx %%rax, %[t4]\n\t"
        "adox %%rax, %[t4]\n\t"                          // t4: the limb above t3 (< 2^34)
        // t4 * C into t0..t3; a carry out of t3 is one more C
        "mulx %[t4], %%rax, %%rcx\n\t"
        "addq %%rax, %[t0]\n\t"
        "adcq %%rcx, %[t1]\n\t"
        "adcq $0, %[t2]\n\t"
        "adcq $0, %[t3]\n\t"
        "sbbq %%rax, %%rax\n\t"                          // rax = -carry
        "andq %%rdx, %%rax\n\t"                          // C or 0
        "addq %%rax, %[t0]\n\t"
        "adcq $0, %[t1]\n\t"
        "adcq $0, %[t2]\n\t"
        "adcq $0, %[t3]\n\t"
        : [t0] "=&r"(t0), [t1] "=&r"(t1), [t2] "=&r"(t2), [t3] "=&r"(t3), [t4] "=&r"(t4), [t5] "=&r"(t5),
          [t6] "=&r"(t6), [t7] "=&r"(t7)
        : [a] "r"(a.d), [b] "r"(b.d), [c] "i"(C), "m"(*(const uint64_t(*)[4])a.d), "m"(*(const uint64_t(*)[4])b.d)
        : "rax", "rcx", "rdx", "cc");
    r.d[0] = t0; r.d[1] = t1; r.d[2] = t2; r.d[3] = t3;
}

static inline void sqr(Fe &r, const Fe &a) { mul(r, a, a); }

// r = a + b (weak): a carry out of 2^256 is C, at most twice
static inline void add(Fe &r, const Fe &a, const Fe &b) {
    uint64_t r0 = a.d[0], r1 = a.d[1], r2 = a.d[2], r3 = a.d[3], k;
    __asm__(
        "addq 0(%[b]), %[r0]\n\t"
        "adcq 8(%[b]), %[r1]\n\t"
        "adcq 16(%[b]), %[r2]\n\t"
        "adcq 24(%[b]), %[r3]\n\t"
        "sbbq %[k], %[k]\n\t"
        "andq %[c], %[k]\n\t"
        "addq %[k], %[r0]\n\t"
        "adcq $0, %[r1]\n\t"
        "adcq $0, %[r2]\n\t"
        "adcq $0, %[r3]\n\t"
        "sbbq %[k], %[k]\n\t"
        "andq %[c], %[k]\n\t"
        "addq %[k], %[r0]\n\t"
        : [r0] "+&r"(r0), [r1] "+&r"(r1), [r2] "+&r"(r2), [r3] "+&r"(r3), [k] "=&r"(k)
        : [b] "r"(b.d), [c] "r"(C), "m"(*(const uint64_t(*)[4])b.d)
        : "cc");
    r.d[0] = r0; r.d[1] = r1; r.d[2] = r2; r.d[3] = r3;
}

// r = a - b (weak): a borrow is 2^256 too many, so C is taken off, at most twice
static inline void sub(Fe &r, const Fe &a, const Fe &b) {
    uint64_t r0 = a.d[0], r1 = a.d[1], r2 = a.d[2], r3 = a.d[3], k;
    __asm__(
        "subq 0(%[b]), %[r0]\n\t"
        "sbbq 8(%[b]), %[r1]\n\t"
        "sbbq 16(%[b]), %[r2]\n\t"
        "sbbq 24(%[b]), %[r3]\n\t"
        "sbbq %[k], %[k]\n\t"
        "andq %[c], %[k]\n\t"
        "subq %[k], %[r0]\n\t"
        "sbbq $0, %[r1]\n\t"
        "sbbq $0, %[r2]\n\t"
        "sbbq $0, %[r3]\n\t"
        "sbbq %[k], %[k]\n\t"
        "andq %[c], %[k]\n\t"
        "subq %[k], %[r0]\n\t"
        : [r0] "+&r"(r0), [r1] "+&r"(r1), [r2] "+&r"(r2), [r3] "+&r"(r3), [k] "=&r"(k)
        : [b] "r"(b.d), [c] "r"(C), "m"(*(const uint64_t(*)[4])b.d)
        : "cc");
    r.d[0] = r0; r.d[1] = r1; r.d[2] = r2; r.d[3] = r3;
}

// the one value below p (a weak value is below 2^256 < 2p: one subtraction at most)
static inline void normalize(Fe &r) {
    uint64_t r0 = r.d[0], r1 = r.d[1], r2 = r.d[2], r3 = r.d[3];
    // r >= p exactly when r + C carries out of 2^256
    uint64_t s0 = r0, s1 = r1, s2 = r2, s3 = r3, k;
    __asm__(
        "addq %[c], %[s0]\n\t"
        "adcq $0, %[s1]\n\t"
        "adcq $0, %[s2]\n\t"
        "adcq $0, %[s3]\n\t"
        "sbbq %[k], %[k]\n\t"
        : [s0] "+&r"(s0), [s1] "+&r"(s1), [s2] "+&r"(s2), [s3] "+&r"(s3), [k] "=&r"(k)
        : [c] "r"(C)
        : "cc");
    r.d[0] = (s0 & k) | (r0 & ~k);
    r.d[1] = (s1 & k) | (r1 & ~k);
    r.d[2] = (s2 & k) | (r2 & ~k);
    r.d[3] = (s3 & k) | (r3 & ~k);
}

// r = a^(p-2) (a != 0 mod p)
static inline void inv(Fe &r, const Fe &a) {
    Fe x2, x3, x6, x9, x11, x22, x44, x88, x176, x220, x223, t1;
    sqr(x2, a); mul(x2, x2, a);
    sqr(x3, x2); mul(x3, x3, a);
    x6 = x3; for (int j = 0; j < 3; j++) { sqr(x6, x6); } mul(x6, x6, x3);
    x9 = x6; for (int j = 0; j < 3; j++) { sqr(x9, x9); } mul(x9, x9, x3);
    x11 = x9; for (int j = 0; j < 2; j++) { sqr(x11, x11); } mul(x11, x11, x2);
    x22 = x11; for (int j = 0; j < 11; j++) { sqr(x22, x22); } mul(x22, x22, x11);
    x44 = x22; for (int j = 0; j < 22; j++) { sqr(x44, x44); } mul(x44, x44, x22);
    x88 = x44; for (int j = 0; j < 44; j++) { sqr(x88, x88); } mul(x88, x88, x44);
    x176 = x88; for (int j = 0; j < 88; j++) { sqr(x176, x176); } mul(x176, x176, x88);
    x220 = x176; for (int j = 0; j < 44; j++) { sqr(x220, x220); } mul(x220, x220, x44);
    x223 = x220; for (int j = 0; j < 3; j++) { sqr(x223, x223); } mul(x223, x223, x3);
    t1 = x223; for (int j = 0; j < 23; j++) { sqr(t1, t1); } mul(t1, t1, x22);
    for (int j = 0; j < 5; j++) { sqr(t1, t1); } mul(t1, t1, a);
    for (int j = 0; j < 3; j++) { sqr(t1, t1); } mul(t1, t1, x2);
    for (int j = 0; j < 2; j++) { sqr(t1, t1); } mul(r, t1, a);
}

}  // namespace fadx
