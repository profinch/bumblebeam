// AMD cards: the same CuDriver table as cudrv.cpp (NVIDIA), filled from AMD's HIP runtime loaded at run time
// (libamdhip64.so with ROCm on Linux, amdhip64_7.dll / amdhip64_6.dll that come with the Radeon driver on Windows).
// gpu.cpp is one code path for both vendors; only these entry points and the kernels (fatbin_hip.cpp) differ.
// No HIP headers: the few types are handles and ints, and the attribute numbers are HIP's (hip_runtime_api.h, the
// same in ROCm 6 and 7), checked for sense once a card is listed.
#include "cudrv.hpp"
#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#endif

CuDriver hipd;

namespace {

typedef int hipError_t;
typedef void *hipDeviceptr_t;
typedef void *hipModule_t;
typedef void *hipFunction_t;
typedef void *hipStream_t;
typedef void *hipEvent_t;

// hipDeviceAttribute_t
enum {
    hipDeviceAttributeKernelExecTimeout = 18,
    hipDeviceAttributeComputeCapabilityMajor = 23,
    hipDeviceAttributeComputeCapabilityMinor = 61,
    hipDeviceAttributeMultiprocessorCount = 63,
    hipDeviceAttributePciBusId = 67,
    hipDeviceAttributePciDeviceId = 68,
    hipDeviceAttributePciDomainID = 69,
};
constexpr hipError_t hipSuccess = 0, hipErrorInvalidValue = 1;

struct Hip {
    hipError_t (*Init)(unsigned);
    hipError_t (*DriverGetVersion)(int *);
    hipError_t (*GetDeviceCount)(int *);
    hipError_t (*DeviceGet)(int *, int);
    hipError_t (*DeviceGetName)(char *, int, int);
    hipError_t (*DeviceGetAttribute)(int *, int, int);
    hipError_t (*DeviceTotalMem)(size_t *, int);
    hipError_t (*SetDevice)(int);
    hipError_t (*ModuleLoadData)(hipModule_t *, const void *);
    hipError_t (*ModuleUnload)(hipModule_t);
    hipError_t (*ModuleGetFunction)(hipFunction_t *, hipModule_t, const char *);
    hipError_t (*ModuleGetGlobal)(hipDeviceptr_t *, size_t *, hipModule_t, const char *);
    hipError_t (*Malloc)(void **, size_t);
    hipError_t (*Free)(void *);
    hipError_t (*HostMalloc)(void **, size_t, unsigned);
    hipError_t (*HostFree)(void *);
    hipError_t (*MemcpyHtoD)(hipDeviceptr_t, void *, size_t);
    hipError_t (*MemcpyDtoH)(void *, hipDeviceptr_t, size_t);
    hipError_t (*MemcpyDtoHAsync)(void *, hipDeviceptr_t, size_t, hipStream_t);
    hipError_t (*MemsetD32Async)(hipDeviceptr_t, int, size_t, hipStream_t);
    hipError_t (*ModuleLaunchKernel)(hipFunction_t, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned,
                                     hipStream_t, void **, void **);
    hipError_t (*StreamCreateWithFlags)(hipStream_t *, unsigned);
    hipError_t (*StreamDestroy)(hipStream_t);
    hipError_t (*StreamSynchronize)(hipStream_t);
    hipError_t (*EventCreateWithFlags)(hipEvent_t *, unsigned);
    hipError_t (*EventDestroy)(hipEvent_t);
    hipError_t (*EventRecord)(hipEvent_t, hipStream_t);
    hipError_t (*EventSynchronize)(hipEvent_t);
    const char *(*GetErrorString)(hipError_t);
} H;

inline hipDeviceptr_t P(CUdeviceptr p) { return (hipDeviceptr_t)(uintptr_t)p; }

// gpu.cpp asks by CUDA's attribute number
CUresult w_attr(int *v, int a, CUdevice d) {
    int h;
    switch (a) {
    case CU_DEVICE_ATTRIBUTE_MULTIPROCESSOR_COUNT: h = hipDeviceAttributeMultiprocessorCount; break;
    case CU_DEVICE_ATTRIBUTE_KERNEL_EXEC_TIMEOUT: h = hipDeviceAttributeKernelExecTimeout; break;
    case CU_DEVICE_ATTRIBUTE_PCI_BUS_ID: h = hipDeviceAttributePciBusId; break;
    case CU_DEVICE_ATTRIBUTE_PCI_DEVICE_ID: h = hipDeviceAttributePciDeviceId; break;
    case CU_DEVICE_ATTRIBUTE_PCI_DOMAIN_ID: h = hipDeviceAttributePciDomainID; break;
    case CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR: h = hipDeviceAttributeComputeCapabilityMajor; break;
    case CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR: h = hipDeviceAttributeComputeCapabilityMinor; break;
    default: return hipErrorInvalidValue;
    }
    return H.DeviceGetAttribute(v, h, d);
}
// a context is the device made current (HIP's contexts are deprecated): the handle is the device's number + 1
CUresult w_ctx_create(CUcontext *c, unsigned, CUdevice d) {
    hipError_t r = H.SetDevice(d);
    if (r == hipSuccess) *c = (CUcontext)(uintptr_t)(d + 1);
    return r;
}
CUresult w_ctx_set(CUcontext c) { return c ? H.SetDevice((int)((uintptr_t)c - 1)) : hipSuccess; }
CUresult w_ctx_destroy(CUcontext) { return hipSuccess; }      // the buffers go with the process
CUresult w_init(unsigned f) { return H.Init(f); }
CUresult w_drv(int *v) { return H.DriverGetVersion(v); }
CUresult w_count(int *n) { return H.GetDeviceCount(n); }
CUresult w_get(CUdevice *d, int i) { return H.DeviceGet(d, i); }
CUresult w_name(char *s, int n, CUdevice d) { return H.DeviceGetName(s, n, d); }
CUresult w_mem(size_t *b, CUdevice d) { return H.DeviceTotalMem(b, d); }
CUresult w_load(CUmodule *m, const void *img, unsigned, void *, void **) { return H.ModuleLoadData((hipModule_t *)m, img); }
CUresult w_unload(CUmodule m) { return H.ModuleUnload((hipModule_t)m); }
CUresult w_func(CUfunction *f, CUmodule m, const char *n) { return H.ModuleGetFunction((hipFunction_t *)f, (hipModule_t)m, n); }
CUresult w_global(CUdeviceptr *p, size_t *b, CUmodule m, const char *n) {
    hipDeviceptr_t q = nullptr;
    hipError_t r = H.ModuleGetGlobal(&q, b, (hipModule_t)m, n);
    *p = (CUdeviceptr)(uintptr_t)q;
    return r;
}
CUresult w_alloc(CUdeviceptr *p, size_t b) {
    void *q = nullptr;
    hipError_t r = H.Malloc(&q, b);
    *p = (CUdeviceptr)(uintptr_t)q;
    return r;
}
CUresult w_free(CUdeviceptr p) { return H.Free((void *)(uintptr_t)p); }
CUresult w_alloc_host(void **p, size_t b) { return H.HostMalloc(p, b, 0); }
CUresult w_free_host(void *p) { return H.HostFree(p); }
CUresult w_htod(CUdeviceptr d, const void *s, size_t b) { return H.MemcpyHtoD(P(d), (void *)s, b); }
CUresult w_dtoh(void *d, CUdeviceptr s, size_t b) { return H.MemcpyDtoH(d, P(s), b); }
CUresult w_dtoh_async(void *d, CUdeviceptr s, size_t b, CUstream st) { return H.MemcpyDtoHAsync(d, P(s), b, (hipStream_t)st); }
CUresult w_memset(CUdeviceptr d, unsigned v, size_t n, CUstream st) { return H.MemsetD32Async(P(d), (int)v, n, (hipStream_t)st); }
CUresult w_launch(CUfunction f, unsigned gx, unsigned gy, unsigned gz, unsigned bx, unsigned by, unsigned bz, unsigned sh,
                  CUstream st, void **args, void **extra) {
    return H.ModuleLaunchKernel((hipFunction_t)f, gx, gy, gz, bx, by, bz, sh, (hipStream_t)st, args, extra);
}
CUresult w_stream(CUstream *s, unsigned f) { return H.StreamCreateWithFlags((hipStream_t *)s, f); }
CUresult w_stream_destroy(CUstream s) { return H.StreamDestroy((hipStream_t)s); }
CUresult w_stream_sync(CUstream s) { return H.StreamSynchronize((hipStream_t)s); }
// CU_EVENT_BLOCKING_SYNC and hipEventBlockingSync are both 1
CUresult w_event(CUevent *e, unsigned f) { return H.EventCreateWithFlags((hipEvent_t *)e, f); }
CUresult w_event_destroy(CUevent e) { return H.EventDestroy((hipEvent_t)e); }
CUresult w_event_record(CUevent e, CUstream s) { return H.EventRecord((hipEvent_t)e, (hipStream_t)s); }
CUresult w_event_sync(CUevent e) { return H.EventSynchronize((hipEvent_t)e); }
CUresult w_err(CUresult r, const char **s) {
    *s = H.GetErrorString ? H.GetErrorString(r) : nullptr;
    return *s ? 0 : 1;
}

}  // namespace

bool hip_load(std::string &why) {
    static bool done = false, ok = false;
    static std::string reason;
    if (done) { why = reason; return ok; }
    done = true;
#ifdef _WIN32
    // the Radeon driver's copy: amdhip64_7.dll (HIP 7), amdhip64_6.dll before it
    HMODULE h = LoadLibraryA("amdhip64_7.dll");
    if (!h) h = LoadLibraryA("amdhip64_6.dll");
    auto sym = [&](const char *n) -> void * { return h ? (void *)GetProcAddress(h, n) : nullptr; };
    if (!h) { reason = "no AMD driver with HIP (amdhip64_7.dll / amdhip64_6.dll)"; why = reason; return false; }
#else
    void *h = dlopen("libamdhip64.so.7", RTLD_NOW);
    if (!h) h = dlopen("libamdhip64.so.6", RTLD_NOW);
    if (!h) h = dlopen("libamdhip64.so", RTLD_NOW);
    if (!h) h = dlopen("/opt/rocm/lib/libamdhip64.so", RTLD_NOW);
    auto sym = [&](const char *n) -> void * { return h ? dlsym(h, n) : nullptr; };
    if (!h) { reason = "no AMD HIP runtime (libamdhip64.so: ROCm)"; why = reason; return false; }
#endif
    bool all = true;
    auto get = [&](void *&slot, const char *name) { slot = sym(name); if (!slot) { all = false; reason = std::string("the HIP runtime has no ") + name; } };
#define GET(field, name) get(*(void **)&H.field, name)
    GET(Init, "hipInit");
    GET(DriverGetVersion, "hipDriverGetVersion");
    GET(GetDeviceCount, "hipGetDeviceCount");
    GET(DeviceGet, "hipDeviceGet");
    GET(DeviceGetName, "hipDeviceGetName");
    GET(DeviceGetAttribute, "hipDeviceGetAttribute");
    GET(DeviceTotalMem, "hipDeviceTotalMem");
    GET(SetDevice, "hipSetDevice");
    GET(ModuleLoadData, "hipModuleLoadData");
    GET(ModuleUnload, "hipModuleUnload");
    GET(ModuleGetFunction, "hipModuleGetFunction");
    GET(ModuleGetGlobal, "hipModuleGetGlobal");
    GET(Malloc, "hipMalloc");
    GET(Free, "hipFree");
    GET(HostMalloc, "hipHostMalloc");
    GET(HostFree, "hipHostFree");
    GET(MemcpyHtoD, "hipMemcpyHtoD");
    GET(MemcpyDtoH, "hipMemcpyDtoH");
    GET(MemcpyDtoHAsync, "hipMemcpyDtoHAsync");
    GET(MemsetD32Async, "hipMemsetD32Async");
    GET(ModuleLaunchKernel, "hipModuleLaunchKernel");
    GET(StreamCreateWithFlags, "hipStreamCreateWithFlags");
    GET(StreamDestroy, "hipStreamDestroy");
    GET(StreamSynchronize, "hipStreamSynchronize");
    GET(EventCreateWithFlags, "hipEventCreateWithFlags");
    GET(EventDestroy, "hipEventDestroy");
    GET(EventRecord, "hipEventRecord");
    GET(EventSynchronize, "hipEventSynchronize");
    GET(GetErrorString, "hipGetErrorString");
#undef GET
    if (!all) { why = reason; return false; }
    hipd.Init = w_init;
    hipd.DriverGetVersion = w_drv;
    hipd.DeviceGetCount = w_count;
    hipd.DeviceGet = w_get;
    hipd.DeviceGetName = w_name;
    hipd.DeviceGetAttribute = w_attr;
    hipd.DeviceTotalMem = w_mem;
    hipd.CtxCreate = w_ctx_create;
    hipd.CtxDestroy = w_ctx_destroy;
    hipd.CtxSetCurrent = w_ctx_set;
    hipd.ModuleLoadDataEx = w_load;
    hipd.ModuleUnload = w_unload;
    hipd.ModuleGetFunction = w_func;
    hipd.ModuleGetGlobal = w_global;
    hipd.MemAlloc = w_alloc;
    hipd.MemFree = w_free;
    hipd.MemAllocHost = w_alloc_host;
    hipd.MemFreeHost = w_free_host;
    hipd.MemcpyHtoD = w_htod;
    hipd.MemcpyDtoH = w_dtoh;
    hipd.MemcpyDtoHAsync = w_dtoh_async;
    hipd.MemsetD32Async = w_memset;
    hipd.LaunchKernel = w_launch;
    hipd.StreamCreate = w_stream;
    hipd.StreamDestroy = w_stream_destroy;
    hipd.StreamSynchronize = w_stream_sync;
    hipd.EventCreate = w_event;
    hipd.EventDestroy = w_event_destroy;
    hipd.EventRecord = w_event_record;
    hipd.EventSynchronize = w_event_sync;
    hipd.GetErrorString = w_err;
    CUresult r = hipd.Init(0);
    if (r) { reason = "hipInit: " + drv_err(hipd, r, "HIP"); why = reason; return false; }
    ok = true;
    return true;
}
