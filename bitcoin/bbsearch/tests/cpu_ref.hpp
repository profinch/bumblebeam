// The processor build's tests' oracle: 256-bit values as 4 limbs, plain compare/add/sub, mul by double-and-add
// modulo the secp256k1 prime (slow, obviously right), and CHECK.
#pragma once
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static int fails = 0;
#define CHECK(c, ...) do { if (!(c)) { if (fails++ < 20) { printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } } while (0)

static const uint64_t P[4] = {0xFFFFFFFEFFFFFC2FULL, ~0ULL, ~0ULL, ~0ULL};

static bool lt(const uint64_t a[4], const uint64_t b[4]) {
    for (int i = 3; i >= 0; i--) if (a[i] != b[i]) return a[i] < b[i];
    return false;
}
static uint64_t raw_add(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    unsigned __int128 c = 0;
    for (int i = 0; i < 4; i++) { c += (unsigned __int128)a[i] + b[i]; r[i] = (uint64_t)c; c >>= 64; }
    return (uint64_t)c;
}
static uint64_t raw_sub(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t br = 0;
    for (int i = 0; i < 4; i++) {
        const uint64_t x = a[i] - b[i], y = x - br;
        br = (a[i] < b[i]) || (x < br);
        r[i] = y;
    }
    return br;
}
static void ref_add(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t t[4];
    const uint64_t c = raw_add(t, a, b);
    if (c || !lt(t, P)) raw_sub(t, t, P);
    memcpy(r, t, 32);
}
static void ref_sub(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t t[4];
    if (raw_sub(t, a, b)) raw_add(t, t, P);
    memcpy(r, t, 32);
}
static void ref_mul(uint64_t r[4], const uint64_t a[4], const uint64_t b[4]) {
    uint64_t acc[4] = {0, 0, 0, 0};
    for (int i = 255; i >= 0; i--) {
        ref_add(acc, acc, acc);
        if ((b[i >> 6] >> (i & 63)) & 1) ref_add(acc, acc, a);
    }
    memcpy(r, acc, 32);
}
