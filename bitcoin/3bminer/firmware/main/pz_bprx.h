#pragma once
// BPRX (bitcoin/puzzle/BPRX-CLIENTS.md): a chunk's leaf from its count and XOR, a block's node over its leaves, and
// the report's `"bprx":{"nodes":[...]}`
#include <stdint.h>
#include <stddef.h>
#include "pz_engine.h"
// leaf = sha256("BPRX/leaf" | origin | var N | var j | u32 n | x); j: the chunk's number from the puzzle's first key
void pz_bprx_leaf(const uint8_t origin[32], int N, const uint32_t j[8], uint32_t n, const uint32_t x[5], uint8_t out[32]);
// the nodes of a lease's `nodes` blocks of 2^node_bits keys each from `from` (the slice's first key, chunk aligned),
// as `,"bprx":{"nodes":["<hex>",...]}` into out (cap bytes); scratch: 32 * 2^(node_bits - 16) bytes. Returns the
// length written, or 0 if it does not fit
size_t pz_bprx_json(const pz_bprx_t *bp, const uint8_t origin[32], int N, const uint32_t from[8], int node_bits, int nodes,
                    uint8_t *scratch, char *out, size_t cap);
