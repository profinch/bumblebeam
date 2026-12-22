#pragma once
// secp256k1's field for the puzzle search: eight 32-bit limbs, least significant first, always fully reduced (< p).
// Plain C for a 32-bit core with a 32x32->64 multiply (Xtensa MULL/MULUH, RISC-V MUL/MULHU); the search's hot path
#include <stdint.h>
#include <stdbool.h>
typedef struct { uint32_t v[8]; } fe_t;
#if defined(__XTENSA__) && defined(ESP_PLATFORM)
// Xtensa: the product and its reduction in assembly (pz_xt.S, tools/gen_pz_xt.py); r may be a or b
void pz_fe_mul(fe_t *r, const fe_t *a, const fe_t *b);
void pz_fe_sqr(fe_t *r, const fe_t *a);
#define fe_mul pz_fe_mul
#define fe_sqr pz_fe_sqr
#define PZ_FE_ASM 1
#else
void fe_mul(fe_t *r, const fe_t *a, const fe_t *b);
void fe_sqr(fe_t *r, const fe_t *a);
#endif
#if defined(ESP_PLATFORM)
#include "sdkconfig.h"
#endif
#if defined(ESP_PLATFORM) && (defined(__riscv) || CONFIG_IDF_TARGET_ESP32 || CONFIG_PZ_S3_IRAM)
// RISC-V and the classic ESP32: add and sub in assembly (pz_rv.S, pz_xt.S); r may be a or b
void pz_fe_add(fe_t *r, const fe_t *a, const fe_t *b);
void pz_fe_sub(fe_t *r, const fe_t *a, const fe_t *b);
#define fe_add pz_fe_add
#define fe_sub pz_fe_sub
#define PZ_ADD_ASM 1
#else
void fe_add(fe_t *r, const fe_t *a, const fe_t *b);
void fe_sub(fe_t *r, const fe_t *a, const fe_t *b);
#endif
void fe_neg(fe_t *r, const fe_t *a);
void fe_inv(fe_t *r, const fe_t *a);                 // 1/a (safegcd, checked); a != 0
bool fe_is_zero(const fe_t *a);
bool fe_eq(const fe_t *a, const fe_t *b);
void fe_set_be(fe_t *r, const uint8_t b[32]);        // big-endian bytes, taken mod p
void fe_get_be(uint8_t b[32], const fe_t *a);
