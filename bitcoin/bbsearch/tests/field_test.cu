// Field arithmetic against exact integers: tests/field_test.py writes pairs, this computes norm(a+b), norm(a-b),
// norm(a*b), norm(a) on the GPU. nvcc -O3 -arch=sm_86 -o field_test tests/field_test.cu
#include <stdio.h>
#include <stdlib.h>
#include <vector>
#include "../kernel/field.cuh"

__global__ void k(const fe *a, const fe *b, fe *out, int n) {
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    if (i >= n) return;
    fe x = a[i], y = b[i], r;
    fe_add(r, x, y); fe_norm(r); out[4 * i] = r;
    fe_sub(r, x, y); fe_norm(r); out[4 * i + 1] = r;
    fe_mul(r, x, y); fe_norm(r); out[4 * i + 2] = r;
    r = x; fe_norm(r); out[4 * i + 3] = r;
}

int main() {
    int n;
    if (fread(&n, 4, 1, stdin) != 1) return 1;
    std::vector<fe> a(n), b(n), o(4 * n);
    if (fread(a.data(), 32, n, stdin) != (size_t)n || fread(b.data(), 32, n, stdin) != (size_t)n) return 1;
    fe *da, *db, *dout;
    cudaMalloc(&da, 32 * n); cudaMalloc(&db, 32 * n); cudaMalloc(&dout, 128 * n);
    cudaMemcpy(da, a.data(), 32 * n, cudaMemcpyHostToDevice);
    cudaMemcpy(db, b.data(), 32 * n, cudaMemcpyHostToDevice);
    k<<<(n + 255) / 256, 256>>>(da, db, dout, n);
    cudaMemcpy(o.data(), dout, 128 * n, cudaMemcpyDeviceToHost);
    fwrite(o.data(), 128, n, stdout);
    return 0;
}
