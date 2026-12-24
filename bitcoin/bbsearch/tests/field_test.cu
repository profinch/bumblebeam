// Field arithmetic against exact integers: tests/field_test.py writes pairs, this computes norm(a+b), norm(a-b),
// norm(a*b), norm(a) on the GPU; fe_sqr(a) and fe_sqr(b) are checked against fe_mul here (exit 1 on a difference).
// nvcc -O3 -arch=sm_86 -o field_test tests/field_test.cu (-DBB_SQR=0: the square as fe_mul(a, a), as before 0.3.1)
// AMD: make field-test-hip (hipcc), the same source through HIP's names
#include <stdio.h>
#if defined(__HIPCC__)
#include <hip/hip_runtime.h>
#define cudaMalloc hipMalloc
#define cudaMemcpy hipMemcpy
#define cudaMemcpyHostToDevice hipMemcpyHostToDevice
#define cudaMemcpyDeviceToHost hipMemcpyDeviceToHost
#endif
#include <stdlib.h>
#include <vector>
#include "../kernel/field.cuh"

__global__ void k(const fe *a, const fe *b, fe *out, int n, unsigned *bad) {
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    if (i >= n) return;
    fe x = a[i], y = b[i], r;
    fe_add(r, x, y); fe_norm(r); out[4 * i] = r;
    fe_sub(r, x, y); fe_norm(r); out[4 * i + 1] = r;
    fe_mul(r, x, y); fe_norm(r); out[4 * i + 2] = r;
    r = x; fe_norm(r); out[4 * i + 3] = r;
    for (int v = 0; v < 2; v++) {
        const fe z = v ? y : x;
        fe q, m;
        fe_sqr(q, z); fe_norm(q);
        fe_mul(m, z, z); fe_norm(m);
        for (int j = 0; j < 8; j++) if (q.w[j] != m.w[j]) { atomicAdd(bad, 1u); break; }
    }
}

int main() {
    int n;
    if (fread(&n, 4, 1, stdin) != 1) return 1;
    std::vector<fe> a(n), b(n), o(4 * n);
    if (fread(a.data(), 32, n, stdin) != (size_t)n || fread(b.data(), 32, n, stdin) != (size_t)n) return 1;
    fe *da, *db, *dout;
    unsigned *dbad, nb = 0;
    cudaMalloc(&da, 32 * n); cudaMalloc(&db, 32 * n); cudaMalloc(&dout, 128 * n); cudaMalloc(&dbad, 4);
    cudaMemcpy(dbad, &nb, 4, cudaMemcpyHostToDevice);
    cudaMemcpy(da, a.data(), 32 * n, cudaMemcpyHostToDevice);
    cudaMemcpy(db, b.data(), 32 * n, cudaMemcpyHostToDevice);
    k<<<(n + 255) / 256, 256>>>(da, db, dout, n, dbad);
    cudaMemcpy(o.data(), dout, 128 * n, cudaMemcpyDeviceToHost);
    cudaMemcpy(&nb, dbad, 4, cudaMemcpyDeviceToHost);
    fwrite(o.data(), 128, n, stdout);
    fprintf(stderr, "fe_sqr: %u of %d values differ from fe_mul(a, a)\n", nb, 2 * n);
    return nb ? 1 : 0;
}
