// The Metal field arithmetic against exact integers, as field_test.cu: tests/field_test.py writes pairs, this computes
// norm(a+b), norm(a-b), norm(a*b), norm(a) on the GPU; fe_sqr(a) is checked against fe_mul(a, a) here (exit 1 on a
// difference).
//   clang++ -fobjc-arc -O2 -o field_test_mac tests/field_test.mm -framework Metal -framework Foundation
//   python3 tests/field_test.py ./field_test_mac        (from bbsearch/: it reads kernel/field.metal.h)
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <stdio.h>
#include <string>
#include <vector>

static const char *KERNEL = R"(
#include <metal_stdlib>
using namespace metal;
typedef uint uint32_t; typedef int int32_t; typedef ulong uint64_t; typedef long int64_t;
FIELD
kernel void k(device const fe *a [[buffer(0)]], device const fe *b [[buffer(1)]], device fe *out [[buffer(2)]],
              constant uint &n [[buffer(3)]], device atomic_uint *bad [[buffer(4)]], uint i [[thread_position_in_grid]]) {
    if (i >= n) return;
    fe x = a[i], y = b[i], r;
    fe_add(r, x, y); fe_norm(r); out[4 * i] = r;
    fe_sub(r, x, y); fe_norm(r); out[4 * i + 1] = r;
    fe_mul(r, x, y); fe_norm(r); out[4 * i + 2] = r;
    r = x; fe_norm(r); out[4 * i + 3] = r;
    fe s, m;
    fe_sqr(s, x); fe_norm(s);
    fe_mul(m, x, x); fe_norm(m);
    for (int k = 0; k < 8; k++) if (s.w[k] != m.w[k]) { atomic_fetch_add_explicit(bad, 1u, memory_order_relaxed); break; }
}
)";

int main() {
    @autoreleasepool {
        uint32_t n;
        if (fread(&n, 4, 1, stdin) != 1) return 1;
        std::vector<uint8_t> a(32 * (size_t)n), b(32 * (size_t)n);
        if (fread(a.data(), 32, n, stdin) != n || fread(b.data(), 32, n, stdin) != n) return 1;
        NSString *field = [NSString stringWithContentsOfFile:@"kernel/field.metal.h" encoding:NSUTF8StringEncoding error:nil];
        if (!field) { fprintf(stderr, "run from bbsearch/: kernel/field.metal.h not found\n"); return 1; }
        std::string src = KERNEL;
        src.replace(src.find("FIELD"), 5, field.UTF8String);
        id<MTLDevice> dev = MTLCreateSystemDefaultDevice();
        NSError *err = nil;
        id<MTLLibrary> lib = [dev newLibraryWithSource:[NSString stringWithUTF8String:src.c_str()] options:nil error:&err];
        if (!lib) { fprintf(stderr, "%s\n", err.localizedDescription.UTF8String); return 1; }
        id<MTLComputePipelineState> ps = [dev newComputePipelineStateWithFunction:[lib newFunctionWithName:@"k"] error:&err];
        id<MTLBuffer> ba = [dev newBufferWithBytes:a.data() length:a.size() options:0];
        id<MTLBuffer> bb = [dev newBufferWithBytes:b.data() length:b.size() options:0];
        id<MTLBuffer> bo = [dev newBufferWithLength:128 * (size_t)n options:0];
        id<MTLBuffer> bbad = [dev newBufferWithLength:4 options:0];
        *(uint32_t *)bbad.contents = 0;
        id<MTLCommandBuffer> cb = [[dev newCommandQueue] commandBuffer];
        id<MTLComputeCommandEncoder> e = [cb computeCommandEncoder];
        [e setComputePipelineState:ps];
        [e setBuffer:ba offset:0 atIndex:0];
        [e setBuffer:bb offset:0 atIndex:1];
        [e setBuffer:bo offset:0 atIndex:2];
        [e setBytes:&n length:4 atIndex:3];
        [e setBuffer:bbad offset:0 atIndex:4];
        [e dispatchThreads:MTLSizeMake(n, 1, 1) threadsPerThreadgroup:MTLSizeMake(256, 1, 1)];
        [e endEncoding];
        [cb commit];
        [cb waitUntilCompleted];
        fwrite(bo.contents, 128, n, stdout);
        const uint32_t nb = *(uint32_t *)bbad.contents;
        fprintf(stderr, "fe_sqr: %u of %u differ from fe_mul(a, a)\n", nb, n);
        if (nb) return 1;
    }
    return 0;
}
