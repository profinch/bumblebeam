// The AMD back end's runtime: the same CuDriver table as cudrv.cpp, filled from AMD's HIP runtime (libamdhip64.so on
// Linux with ROCm, amdhip64_*.dll that comes with the Radeon driver on Windows), loaded at run time. gpu.cpp is the same
// code for both vendors: only these entry points and the kernels (a code object bundle, fatbin_hip.cpp) differ.
// HIP's headers give the types and the attribute numbers only: nothing here links against HIP.
#include "cudrv.hpp"
#include <hip/hip_runtime_api.h>
#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#endif

CuDriver cu;

namespace {

struct Hip {
    decltype(&hipInit) Init;
    decltype(&hipDriverGetVersion) DriverGetVersion;
    decltype(&hipGetDeviceCount) GetDeviceCount;
    decltype(&hipDeviceGet) DeviceGet;
    decltype(&hipDeviceGetName) DeviceGetName;
    decltype(&hipDeviceGetAttribute) DeviceGetAttribute;
    decltype(&hipDeviceTotalMem) DeviceTotalMem;
    decltype(&hipSetDevice) SetDevice;
    decltype(&hipModuleLoadData) ModuleLoadData;
    decltype(&hipModuleGetFunction) ModuleGetFunction;
    decltype(&hipModuleGetGlobal) ModuleGetGlobal;
    hipError_t (*Malloc)(void **, size_t);                 // hipMalloc and hipHostMalloc have C++ template overloads
    decltype(&hipFree) Free;
    hipError_t (*HostMalloc)(void **, size_t, unsigned int);
    decltype(&hipHostFree) HostFree;
    decltype(&hipMemcpyHtoD) MemcpyHtoD;
    decltype(&hipMemcpyDtoH) MemcpyDtoH;
    decltype(&hipMemcpyDtoHAsync) MemcpyDtoHAsync;
    decltype(&hipMemsetD32Async) MemsetD32Async;
    decltype(&hipModuleLaunchKernel) ModuleLaunchKernel;
    decltype(&hipStreamCreateWithFlags) StreamCreateWithFlags;
    decltype(&hipStreamDestroy) StreamDestroy;
    decltype(&hipStreamSynchronize) StreamSynchronize;
    decltype(&hipEventCreateWithFlags) EventCreateWithFlags;
    decltype(&hipEventDestroy) EventDestroy;
    decltype(&hipEventRecord) EventRecord;
    decltype(&hipEventSynchronize) EventSynchronize;
    decltype(&hipGetErrorString) GetErrorString;
} hip;

inline hipDeviceptr_t P(CUdeviceptr p) { return (hipDeviceptr_t)(uintptr_t)p; }

// HIP's attribute numbers are its own: the few gpu.cpp asks for, by CUDA's number
CUresult w_attr(int *v, int a, CUdevice d) {
    hipDeviceAttribute_t h;
    switch (a) {
    case CU_DEVICE_ATTRIBUTE_MULTIPROCESSOR_COUNT: h = hipDeviceAttributeMultiprocessorCount; break;
    case CU_DEVICE_ATTRIBUTE_KERNEL_EXEC_TIMEOUT: h = hipDeviceAttributeKernelExecTimeout; break;
    case CU_DEVICE_ATTRIBUTE_PCI_BUS_ID: h = hipDeviceAttributePciBusId; break;
    case CU_DEVICE_ATTRIBUTE_PCI_DEVICE_ID: h = hipDeviceAttributePciDeviceId; break;
    case CU_DEVICE_ATTRIBUTE_PCI_DOMAIN_ID: h = hipDeviceAttributePciDomainID; break;
    case CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MAJOR: h = hipDeviceAttributeComputeCapabilityMajor; break;
    case CU_DEVICE_ATTRIBUTE_COMPUTE_CAPABILITY_MINOR: h = hipDeviceAttributeComputeCapabilityMinor; break;
    default: return (CUresult)hipErrorInvalidValue;
    }
    return hip.DeviceGetAttribute(v, h, d);
}
// a context is the device made current (HIP's contexts are deprecated): the handle is the device's number + 1
CUresult w_ctx_create(CUcontext *c, unsigned, CUdevice d) {
    hipError_t r = hip.SetDevice(d);
    if (r == hipSuccess) *c = (CUcontext)(uintptr_t)(d + 1);
    return r;
}
CUresult w_ctx_set(CUcontext c) { return c ? hip.SetDevice((int)((uintptr_t)c - 1)) : hipSuccess; }
CUresult w_ctx_destroy(CUcontext) { return hipSuccess; }      // the buffers go with the process
CUresult w_init(unsigned f) { return hip.Init(f); }
CUresult w_drv(int *v) { return hip.DriverGetVersion(v); }
CUresult w_count(int *n) { return hip.GetDeviceCount(n); }
CUresult w_get(CUdevice *d, int i) { return hip.DeviceGet(d, i); }
CUresult w_name(char *s, int n, CUdevice d) { return hip.DeviceGetName(s, n, d); }
CUresult w_mem(size_t *b, CUdevice d) { return hip.DeviceTotalMem(b, d); }
CUresult w_load(CUmodule *m, const void *img, unsigned, void *, void **) { return hip.ModuleLoadData((hipModule_t *)m, img); }
CUresult w_func(CUfunction *f, CUmodule m, const char *n) { return hip.ModuleGetFunction((hipFunction_t *)f, (hipModule_t)m, n); }
CUresult w_global(CUdeviceptr *p, size_t *b, CUmodule m, const char *n) {
    hipDeviceptr_t q = nullptr;
    hipError_t r = hip.ModuleGetGlobal(&q, b, (hipModule_t)m, n);
    *p = (CUdeviceptr)(uintptr_t)q;
    return r;
}
CUresult w_alloc(CUdeviceptr *p, size_t b) {
    void *q = nullptr;
    hipError_t r = hip.Malloc(&q, b);
    *p = (CUdeviceptr)(uintptr_t)q;
    return r;
}
CUresult w_free(CUdeviceptr p) { return hip.Free((void *)(uintptr_t)p); }
CUresult w_alloc_host(void **p, size_t b) { return hip.HostMalloc(p, b, 0); }
CUresult w_free_host(void *p) { return hip.HostFree(p); }
CUresult w_htod(CUdeviceptr d, const void *s, size_t b) { return hip.MemcpyHtoD(P(d), (void *)s, b); }
CUresult w_dtoh(void *d, CUdeviceptr s, size_t b) { return hip.MemcpyDtoH(d, P(s), b); }
CUresult w_dtoh_async(void *d, CUdeviceptr s, size_t b, CUstream st) { return hip.MemcpyDtoHAsync(d, P(s), b, (hipStream_t)st); }
CUresult w_memset(CUdeviceptr d, unsigned v, size_t n, CUstream st) { return hip.MemsetD32Async(P(d), (int)v, n, (hipStream_t)st); }
CUresult w_launch(CUfunction f, unsigned gx, unsigned gy, unsigned gz, unsigned bx, unsigned by, unsigned bz, unsigned sh,
                  CUstream st, void **args, void **extra) {
    return hip.ModuleLaunchKernel((hipFunction_t)f, gx, gy, gz, bx, by, bz, sh, (hipStream_t)st, args, extra);
}
CUresult w_stream(CUstream *s, unsigned f) { return hip.StreamCreateWithFlags((hipStream_t *)s, f); }
CUresult w_stream_destroy(CUstream s) { return hip.StreamDestroy((hipStream_t)s); }
CUresult w_stream_sync(CUstream s) { return hip.StreamSynchronize((hipStream_t)s); }
// CU_EVENT_BLOCKING_SYNC and hipEventBlockingSync are both 1
CUresult w_event(CUevent *e, unsigned f) { return hip.EventCreateWithFlags((hipEvent_t *)e, f); }
CUresult w_event_destroy(CUevent e) { return hip.EventDestroy((hipEvent_t)e); }
CUresult w_event_record(CUevent e, CUstream s) { return hip.EventRecord((hipEvent_t)e, (hipStream_t)s); }
CUresult w_event_sync(CUevent e) { return hip.EventSynchronize((hipEvent_t)e); }
CUresult w_err(CUresult r, const char **s) {
    *s = hip.GetErrorString ? hip.GetErrorString((hipError_t)r) : nullptr;
    return *s ? 0 : 1;
}

}  // namespace

std::string cu_err(CUresult r) {
    const char *s = nullptr;
    if (cu.GetErrorString && cu.GetErrorString(r, &s) == 0 && s) return std::string(s) + " (" + std::to_string(r) + ")";
    return "HIP error " + std::to_string(r);
}

bool cu_load(std::string &why) {
    static bool done = false, ok = false;
    static std::string reason;
    if (done) { why = reason; return ok; }
    done = true;
#ifdef _WIN32
    // the Radeon driver's copy: amdhip64_7.dll (ROCm 7), amdhip64_6.dll before it
    HMODULE h = LoadLibraryA("amdhip64_7.dll");
    if (!h) h = LoadLibraryA("amdhip64_6.dll");
    auto sym = [&](const char *n) -> void * { return h ? (void *)GetProcAddress(h, n) : nullptr; };
    if (!h) { reason = "amdhip64_7.dll / amdhip64_6.dll not found: no AMD Radeon driver with HIP"; why = reason; return false; }
#else
    void *h = dlopen("libamdhip64.so.7", RTLD_NOW);
    if (!h) h = dlopen("libamdhip64.so.6", RTLD_NOW);
    if (!h) h = dlopen("libamdhip64.so", RTLD_NOW);
    if (!h) h = dlopen("/opt/rocm/lib/libamdhip64.so", RTLD_NOW);
    auto sym = [&](const char *n) -> void * { return h ? dlsym(h, n) : nullptr; };
    if (!h) { reason = "libamdhip64.so not found: AMD cards need ROCm's HIP runtime"; why = reason; return false; }
#endif
    bool all = true;
    auto get = [&](void *&slot, const char *name) { slot = sym(name); if (!slot) { all = false; reason = std::string("the HIP runtime has no ") + name; } };
#define GET(field, name) get(*(void **)&hip.field, name)
    GET(Init, "hipInit");
    GET(DriverGetVersion, "hipDriverGetVersion");
    GET(GetDeviceCount, "hipGetDeviceCount");
    GET(DeviceGet, "hipDeviceGet");
    GET(DeviceGetName, "hipDeviceGetName");
    GET(DeviceGetAttribute, "hipDeviceGetAttribute");
    GET(DeviceTotalMem, "hipDeviceTotalMem");
    GET(SetDevice, "hipSetDevice");
    GET(ModuleLoadData, "hipModuleLoadData");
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
    cu.Init = w_init;
    cu.DriverGetVersion = w_drv;
    cu.DeviceGetCount = w_count;
    cu.DeviceGet = w_get;
    cu.DeviceGetName = w_name;
    cu.DeviceGetAttribute = w_attr;
    cu.DeviceTotalMem = w_mem;
    cu.CtxCreate = w_ctx_create;
    cu.CtxDestroy = w_ctx_destroy;
    cu.CtxSetCurrent = w_ctx_set;
    cu.ModuleLoadDataEx = w_load;
    cu.ModuleGetFunction = w_func;
    cu.ModuleGetGlobal = w_global;
    cu.MemAlloc = w_alloc;
    cu.MemFree = w_free;
    cu.MemAllocHost = w_alloc_host;
    cu.MemFreeHost = w_free_host;
    cu.MemcpyHtoD = w_htod;
    cu.MemcpyDtoH = w_dtoh;
    cu.MemcpyDtoHAsync = w_dtoh_async;
    cu.MemsetD32Async = w_memset;
    cu.LaunchKernel = w_launch;
    cu.StreamCreate = w_stream;
    cu.StreamDestroy = w_stream_destroy;
    cu.StreamSynchronize = w_stream_sync;
    cu.EventCreate = w_event;
    cu.EventDestroy = w_event_destroy;
    cu.EventRecord = w_event_record;
    cu.EventSynchronize = w_event_sync;
    cu.GetErrorString = w_err;
    CUresult r = cu.Init(0);
    if (r) { reason = "hipInit: " + cu_err(r); why = reason; return false; }
    ok = true;
    return true;
}
