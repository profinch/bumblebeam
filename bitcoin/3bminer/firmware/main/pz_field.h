#pragma once
// secp256k1's field for the puzzle search: eight 32-bit limbs, least significant first, always fully reduced (< p).
// Plain C for a 32-bit core with a 32x32->64 multiply (Xtensa MULL/MULUH, RISC-V MUL/MULHU); the search's hot path
#include <stdint.h>
#include <stdbool.h>
typedef struct { uint32_t v[8]; } fe_t;
void fe_mul(fe_t *r, const fe_t *a, const fe_t *b);
void fe_sqr(fe_t *r, const fe_t *a);
void fe_add(fe_t *r, const fe_t *a, const fe_t *b);
void fe_sub(fe_t *r, const fe_t *a, const fe_t *b);
void fe_neg(fe_t *r, const fe_t *a);
void fe_inv(fe_t *r, const fe_t *a);                 // a^(p-2); a != 0
bool fe_is_zero(const fe_t *a);
bool fe_eq(const fe_t *a, const fe_t *b);
void fe_set_be(fe_t *r, const uint8_t b[32]);        // big-endian bytes, taken mod p
void fe_get_be(uint8_t b[32], const fe_t *a);
