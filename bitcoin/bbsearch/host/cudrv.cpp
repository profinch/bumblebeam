#include "cudrv.hpp"
#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#endif

CuDriver cu;

std::string drv_err(const CuDriver &d, CUresult r, const char *api) {
    const char *s = nullptr;
    if (d.GetErrorString && d.GetErrorString(r, &s) == 0 && s) return std::string(s) + " (" + std::to_string(r) + ")";
    return std::string(api) + " error " + std::to_string(r);
}

std::string cu_err(CUresult r) { return drv_err(cu, r, "CUDA"); }

bool cu_load(std::string &why) {
    static bool done = false, ok = false;
    static std::string reason;
    if (done) { why = reason; return ok; }
    done = true;
#ifdef _WIN32
    HMODULE h = LoadLibraryA("nvcuda.dll");
    auto sym = [&](const char *n) -> void * { return h ? (void *)GetProcAddress(h, n) : nullptr; };
    if (!h) { reason = "nvcuda.dll not found: no NVIDIA driver"; why = reason; return false; }
#else
    void *h = dlopen("libcuda.so.1", RTLD_NOW);
    if (!h) h = dlopen("libcuda.so", RTLD_NOW);
    auto sym = [&](const char *n) -> void * { return h ? dlsym(h, n) : nullptr; };
    if (!h) { reason = "libcuda.so.1 not found: no NVIDIA driver"; why = reason; return false; }
#endif
    bool all = true;
    auto get = [&](void *&slot, const char *name) { slot = sym(name); if (!slot) { all = false; reason = std::string("the driver has no ") + name; } };
#define GET(field, name) get(*(void **)&cu.field, name)
    GET(Init, "cuInit");
    GET(DriverGetVersion, "cuDriverGetVersion");
    GET(DeviceGetCount, "cuDeviceGetCount");
    GET(DeviceGet, "cuDeviceGet");
    GET(DeviceGetName, "cuDeviceGetName");
    GET(DeviceGetAttribute, "cuDeviceGetAttribute");
    GET(DeviceTotalMem, "cuDeviceTotalMem_v2");
    GET(CtxCreate, "cuCtxCreate_v2");
    GET(CtxDestroy, "cuCtxDestroy_v2");
    GET(CtxSetCurrent, "cuCtxSetCurrent");
    GET(ModuleLoadDataEx, "cuModuleLoadDataEx");
    GET(ModuleUnload, "cuModuleUnload");
    GET(ModuleGetFunction, "cuModuleGetFunction");
    GET(ModuleGetGlobal, "cuModuleGetGlobal_v2");
    GET(MemAlloc, "cuMemAlloc_v2");
    GET(MemFree, "cuMemFree_v2");
    GET(MemAllocHost, "cuMemAllocHost_v2");
    GET(MemFreeHost, "cuMemFreeHost");
    GET(MemcpyHtoD, "cuMemcpyHtoD_v2");
    GET(MemcpyDtoH, "cuMemcpyDtoH_v2");
    GET(MemcpyDtoHAsync, "cuMemcpyDtoHAsync_v2");
    GET(MemsetD32Async, "cuMemsetD32Async");
    GET(LaunchKernel, "cuLaunchKernel");
    GET(StreamCreate, "cuStreamCreate");
    GET(StreamDestroy, "cuStreamDestroy_v2");
    GET(StreamSynchronize, "cuStreamSynchronize");
    GET(EventCreate, "cuEventCreate");
    GET(EventDestroy, "cuEventDestroy_v2");
    GET(EventRecord, "cuEventRecord");
    GET(EventSynchronize, "cuEventSynchronize");
    GET(GetErrorString, "cuGetErrorString");
#undef GET
    if (!all) { why = reason; return false; }
    CUresult r = cu.Init(0);
    if (r) { reason = "cuInit: " + cu_err(r); why = reason; return false; }
    ok = true;
    return true;
}
