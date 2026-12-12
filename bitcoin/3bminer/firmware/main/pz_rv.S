// The puzzle field's add and sub on RISC-V (the P4, C3, C6): pz_fe_add(r, a, b), pz_fe_sub(r, a, b), r = a +- b mod p,
// a, b < p, r may be a or b (all limbs are loaded before the first store). SLTU carries, the eight limbs of r in registers
// and one store each, each limb loaded two limbs ahead of its use (a load's result is not ready the next cycle): ~63
// instructions on the common path. Checked on the board against the C (the host's and Xtensa's) by a fuzz in the bench build
    .section .iram1.pz_rv, "ax"
    .align 2

    .global pz_fe_sub
    .type   pz_fe_sub, @function
pz_fe_sub:
    lw      a3, 0(a1)
    lw      t0, 0(a2)
    lw      a4, 4(a1)
    lw      t1, 4(a2)
    sltu    t2, a3, t0
    sub     a3, a3, t0
    lw      a5, 8(a1)
    lw      t0, 8(a2)
    sltu    t3, a4, t1
    sub     a4, a4, t1
    lw      a6, 12(a1)
    lw      t1, 12(a2)
    sltu    t4, a4, t2
    sub     a4, a4, t2
    or      t2, t3, t4
    sltu    t3, a5, t0
    sub     a5, a5, t0
    lw      a7, 16(a1)
    lw      t0, 16(a2)
    sltu    t4, a5, t2
    sub     a5, a5, t2
    or      t2, t3, t4
    sltu    t3, a6, t1
    sub     a6, a6, t1
    lw      t5, 20(a1)
    lw      t1, 20(a2)
    sltu    t4, a6, t2
    sub     a6, a6, t2
    or      t2, t3, t4
    sltu    t3, a7, t0
    sub     a7, a7, t0
    lw      t6, 24(a1)
    lw      t0, 24(a2)
    sltu    t4, a7, t2
    sub     a7, a7, t2
    or      t2, t3, t4
    sltu    t3, t5, t1
    sub     t5, t5, t1
    lw      t1, 28(a2)
    lw      a1, 28(a1)
    sltu    t4, t5, t2
    sub     t5, t5, t2
    or      t2, t3, t4
    sltu    t3, t6, t0
    sub     t6, t6, t0
    sltu    t4, t6, t2
    sub     t6, t6, t2
    or      t2, t3, t4
    sltu    t3, a1, t1
    sub     a1, a1, t1
    sltu    t4, a1, t2
    sub     a1, a1, t2
    or      t2, t3, t4
    bnez    t2, 3f
1:  sw      a3, 0(a0)
    sw      a4, 4(a0)
    sw      a5, 8(a0)
    sw      a6, 12(a0)
    sw      a7, 16(a0)
    sw      t5, 20(a0)
    sw      t6, 24(a0)
    sw      a1, 28(a0)
    ret
3:  // borrowed: + p = - (2^32 + 977) mod 2^256 (a - b + p > 0: no borrow out of the top)
    li      t0, 977
    sltu    t1, a3, t0
    sub     a3, a3, t0
    addi    t1, t1, 1
    sltu    t3, a4, t1
    sub     a4, a4, t1
    beqz    t3, 1b
    seqz    t3, a5
    addi    a5, a5, -1
    beqz    t3, 1b
    seqz    t3, a6
    addi    a6, a6, -1
    beqz    t3, 1b
    seqz    t3, a7
    addi    a7, a7, -1
    beqz    t3, 1b
    seqz    t3, t5
    addi    t5, t5, -1
    beqz    t3, 1b
    seqz    t3, t6
    addi    t6, t6, -1
    beqz    t3, 1b
    addi    a1, a1, -1
    j       1b
    .size   pz_fe_sub, . - pz_fe_sub

    .global pz_fe_add
    .type   pz_fe_add, @function
pz_fe_add:
    lw      a3, 0(a1)
    lw      t0, 0(a2)
    lw      a4, 4(a1)
    lw      t1, 4(a2)
    add     a3, a3, t0
    sltu    t2, a3, t0
    lw      a5, 8(a1)
    lw      t0, 8(a2)
    add     a4, a4, t1
    sltu    t3, a4, t1
    lw      a6, 12(a1)
    lw      t1, 12(a2)
    add     a4, a4, t2
    sltu    t4, a4, t2
    or      t2, t3, t4
    add     a5, a5, t0
    sltu    t3, a5, t0
    lw      a7, 16(a1)
    lw      t0, 16(a2)
    add     a5, a5, t2
    sltu    t4, a5, t2
    or      t2, t3, t4
    add     a6, a6, t1
    sltu    t3, a6, t1
    lw      t5, 20(a1)
    lw      t1, 20(a2)
    add     a6, a6, t2
    sltu    t4, a6, t2
    or      t2, t3, t4
    add     a7, a7, t0
    sltu    t3, a7, t0
    lw      t6, 24(a1)
    lw      t0, 24(a2)
    add     a7, a7, t2
    sltu    t4, a7, t2
    or      t2, t3, t4
    add     t5, t5, t1
    sltu    t3, t5, t1
    lw      t1, 28(a2)
    lw      a1, 28(a1)
    add     t5, t5, t2
    sltu    t4, t5, t2
    or      t2, t3, t4
    add     t6, t6, t0
    sltu    t3, t6, t0
    add     t6, t6, t2
    sltu    t4, t6, t2
    or      t2, t3, t4
    add     a1, a1, t1
    sltu    t3, a1, t1
    add     a1, a1, t2
    sltu    t4, a1, t2
    or      t2, t3, t4
    bnez    t2, 3f
    // r >= p only if r2..r7 are all ones and r1:r0 >= FFFFFFFE:FFFFFC2F
    and     t0, a5, a6
    and     t0, t0, a7
    and     t0, t0, t5
    and     t0, t0, t6
    and     t0, t0, a1
    addi    t0, t0, 1
    bnez    t0, 1f
    li      t1, -2
    bltu    a4, t1, 1f
    bne     a4, t1, 3f
    li      t1, -977
    bltu    a3, t1, 1f
3:  // a + b >= p: - p = + 2^32 + 977 mod 2^256 (with a carry out of the sum, r + 2^256 - p fits)
    li      t1, 977
    add     a3, a3, t1
    sltu    t0, a3, t1
    addi    t0, t0, 1
    add     a4, a4, t0
    sltu    t3, a4, t0
    beqz    t3, 1f
    addi    a5, a5, 1
    bnez    a5, 1f
    addi    a6, a6, 1
    bnez    a6, 1f
    addi    a7, a7, 1
    bnez    a7, 1f
    addi    t5, t5, 1
    bnez    t5, 1f
    addi    t6, t6, 1
    bnez    t6, 1f
    addi    a1, a1, 1
1:  sw      a3, 0(a0)
    sw      a4, 4(a0)
    sw      a5, 8(a0)
    sw      a6, 12(a0)
    sw      a7, 16(a0)
    sw      t5, 20(a0)
    sw      t6, 24(a0)
    sw      a1, 28(a0)
    ret
    .size   pz_fe_add, . - pz_fe_add
