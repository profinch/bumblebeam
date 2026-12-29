#include "util.hpp"
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <chrono>
#include <thread>
#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#include <io.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <sddl.h>
#else
#ifdef __APPLE__
#include <limits.h>
#include <mach-o/dyld.h>
#else
#include <sys/random.h>
#endif
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <dirent.h>
#endif
#include <string.h>
#include <algorithm>

void os_random(void *buf, size_t n) {
#ifdef _WIN32
    if (BCryptGenRandom(nullptr, (PUCHAR)buf, (ULONG)n, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) { fprintf(stderr, "no OS random numbers\n"); abort(); }
#elif defined(__APPLE__)
    arc4random_buf(buf, n);                   // the kernel's CSPRNG; cannot fail
#else
    uint8_t *p = (uint8_t *)buf;
    while (n) {
        ssize_t r = getrandom(p, n, 0);
        if (r < 0) { if (errno == EINTR) continue; fprintf(stderr, "no OS random numbers\n"); abort(); }
        p += r; n -= (size_t)r;
    }
#endif
}

double now_s() {
    using namespace std::chrono;
    return duration<double>(steady_clock::now().time_since_epoch()).count();
}
int64_t unix_now() { return (int64_t)time(nullptr); }
void sleep_ms(int ms) { std::this_thread::sleep_for(std::chrono::milliseconds(ms)); }

std::string fmt_rate(double r) {
    char b[64];
    if (r >= 1e9) snprintf(b, sizeof b, "%.2f G keys/s", r / 1e9);
    else if (r >= 1e6) snprintf(b, sizeof b, "%.1f M keys/s", r / 1e6);
    else snprintf(b, sizeof b, "%.0f keys/s", r);
    return b;
}
// three digits at least and the unit's letter: 9.87 G, 98.7 G, 987 G
static std::string si(double n) {
    static const char *U[] = {"", " k", " M", " G", " T", " P", " E"};
    int u = 0;
    while (n >= 999.5 && u < 6) { n /= 1000; u++; }
    char b[48];
    snprintf(b, sizeof b, "%.*f%s", !u || n >= 99.95 ? 0 : n >= 9.995 ? 1 : 2, n, U[u]);
    return b;
}
std::string fmt_count(double n) { return si(n); }
std::string fmt_speed(double r) {
    return si(r) + "/s";
}
std::string fmt_clock(double s) {
    const long long t = s > 0 ? (long long)s : 0;
    char b[64];
    if (t < 3600) snprintf(b, sizeof b, "%lld:%02lld", t / 60, t % 60);
    else if (t < 86400) snprintf(b, sizeof b, "%lld:%02lld:%02lld", t / 3600, t / 60 % 60, t % 60);
    else snprintf(b, sizeof b, "%lldd %lld:%02lld:%02lld", t / 86400, t / 3600 % 24, t / 60 % 60, t % 60);
    return b;
}
std::string fmt_dur(double s) {
    char b[64];
    if (s < 60) snprintf(b, sizeof b, "%.1f s", s);
    else if (s < 3600) snprintf(b, sizeof b, "%d min %d s", (int)s / 60, (int)s % 60);
    else snprintf(b, sizeof b, "%d h %d min", (int)s / 3600, ((int)s % 3600) / 60);
    return b;
}
std::string trim(const std::string &s) {
    size_t a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n");
    return a == std::string::npos ? "" : s.substr(a, b - a + 1);
}

std::string timestamp_utc() {
    time_t t = time(nullptr);
    struct tm g;
#ifdef _WIN32
    gmtime_s(&g, &t);
#else
    gmtime_r(&t, &g);
#endif
    char b[32];
    strftime(b, sizeof b, "%Y-%m-%d %H:%M:%S UTC", &g);
    return b;
}

bool write_private(const std::string &path, const std::string &text, std::string &why) {
#ifdef _WIN32
    // the owner and SYSTEM alone, protected from the directory's inherited rights (a C:\ folder lets every user read)
    PSECURITY_DESCRIPTOR sd = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorA("D:P(A;;FA;;;OW)(A;;FA;;;SY)", SDDL_REVISION_1, &sd, nullptr)) {
        why = "cannot make the file's access list";
        return false;
    }
    SECURITY_ATTRIBUTES sa = {sizeof sa, sd, FALSE};
    HANDLE h = CreateFileA(path.c_str(), GENERIC_WRITE, 0, &sa, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    LocalFree(sd);
    if (h == INVALID_HANDLE_VALUE) { why = "cannot create " + path + " (Windows error " + std::to_string(GetLastError()) + ")"; return false; }
    DWORD put = 0;
    bool ok = WriteFile(h, text.data(), (DWORD)text.size(), &put, nullptr) && put == text.size() && FlushFileBuffers(h);
    CloseHandle(h);
#else
    int fd = open(path.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) { why = "cannot create " + path + ": " + strerror(errno); return false; }
    bool ok = write(fd, text.data(), text.size()) == (ssize_t)text.size() && fsync(fd) == 0;
    close(fd);
#endif
    if (!ok) why = "cannot write " + path;
    return ok;
}

int64_t unix_from_utc(int y, int m, int d, int h, int mi, int s) {
    // days from 1970-01-01 (H. Hinnant's days_from_civil)
    y -= m <= 2;
    const int64_t era = (y >= 0 ? y : y - 399) / 400;
    const unsigned yoe = (unsigned)(y - era * 400);
    const unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
    const unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    const int64_t days = era * 146097 + (int64_t)doe - 719468;
    return days * 86400 + h * 3600 + mi * 60 + s;
}

int64_t parse_http_date(const std::string &v) {
    static const char *M = "JanFebMarAprMayJunJulAugSepOctNovDec";
    char mon[4] = {0};
    int d, y, h, mi, s;
    const char *p = strchr(v.c_str(), ',');
    if (!p || sscanf(p + 1, " %d %3s %d %d:%d:%d", &d, mon, &y, &h, &mi, &s) != 6) return 0;
    const char *f = strstr(M, mon);
    if (!f || strlen(mon) != 3 || (f - M) % 3) return 0;
    if (y < 2000 || y > 9999 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return 0;
    return unix_from_utc(y, (int)(f - M) / 3 + 1, d, h, mi, s);
}

bool file_exists(const std::string &path) {
    struct stat st;
    return stat(path.c_str(), &st) == 0;
}

bool read_file(const std::string &path, std::string &out) {
    FILE *f = fopen(path.c_str(), "rb");
    if (!f) return false;
    out.clear();
    char b[4096];
    size_t n;
    while ((n = fread(b, 1, sizeof b, f)) > 0 && out.size() < (1 << 20)) out.append(b, n);
    fclose(f);
    return true;
}

bool write_replace(const std::string &path, const std::string &text) {
    const std::string tmp = path + ".new";
    FILE *f = fopen(tmp.c_str(), "wb");
    if (!f) return false;
    bool ok = fwrite(text.data(), 1, text.size(), f) == text.size();
    ok = fclose(f) == 0 && ok;
    if (!ok) { remove(tmp.c_str()); return false; }
#ifdef _WIN32
    return MoveFileExA(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING) != 0;
#else
    return rename(tmp.c_str(), path.c_str()) == 0;
#endif
}

std::vector<std::string> list_dir(const std::string &dir) {
    std::vector<std::string> out;
#ifdef _WIN32
    WIN32_FIND_DATAA fd;
    HANDLE h = FindFirstFileA((dir + "\\*").c_str(), &fd);
    if (h == INVALID_HANDLE_VALUE) return out;
    do { if (!(fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) out.push_back(fd.cFileName); } while (FindNextFileA(h, &fd));
    FindClose(h);
#else
    DIR *d = opendir(dir.c_str());
    if (!d) return out;
    while (struct dirent *e = readdir(d)) if (e->d_name[0] != '.') out.push_back(e->d_name);
    closedir(d);
#endif
    std::sort(out.begin(), out.end());
    return out;
}

bool dir_ready(const std::string &dir, std::string &why) {
    if (!file_exists(dir)) {
#ifdef _WIN32
        if (!CreateDirectoryA(dir.c_str(), nullptr)) { why = "cannot make the directory " + dir; return false; }
#else
        if (mkdir(dir.c_str(), 0700) != 0) { why = "cannot make the directory " + dir + ": " + strerror(errno); return false; }
#endif
    }
    uint8_t r[8];
    os_random(r, sizeof r);
    char name[64];
    snprintf(name, sizeof name, "/.bbsearch-test-%02x%02x%02x%02x%02x%02x", r[0], r[1], r[2], r[3], r[4], r[5]);
    const std::string p = dir + name;
    if (!write_private(p, "a test that the directory takes files\n", why)) { why = "cannot write into " + dir + " (" + why + ")"; return false; }
    remove(p.c_str());
    return true;
}

std::string exe_dir() {
#ifdef _WIN32
    char b[MAX_PATH * 2] = {0};
    DWORD n = GetModuleFileNameA(nullptr, b, sizeof b - 1);
    std::string p(b, n);
    const size_t s = p.find_last_of("\\/");
#elif defined(__APPLE__)
    char b[4096] = {0}, r[PATH_MAX] = {0};
    uint32_t len = sizeof b;
    std::string p;
    if (_NSGetExecutablePath(b, &len) == 0) p = realpath(b, r) ? r : b;
    const size_t s = p.rfind('/');
#else
    char b[4096] = {0};
    ssize_t n = readlink("/proc/self/exe", b, sizeof b - 1);
    std::string p(b, n > 0 ? (size_t)n : 0);
    const size_t s = p.rfind('/');
#endif
    return s == std::string::npos ? "." : p.substr(0, s);
}

void set_title(const std::string &t) {
#ifdef _WIN32
    SetConsoleTitleA(t.c_str());
#else
    (void)t;
#endif
}
