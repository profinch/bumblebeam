#include "net.hpp"
#include <windows.h>
#include <winhttp.h>
#include "util.hpp"

static std::wstring UA;
static HINTERNET SESSION = nullptr;

static std::wstring widen(const std::string &s) {
    if (s.empty()) return std::wstring();
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    std::wstring w(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &w[0], n);
    return w;
}

bool http_init(const std::string &ua, std::string &why) {
    UA = widen(ua);
    SESSION = WinHttpOpen(UA.c_str(), WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!SESSION) SESSION = WinHttpOpen(UA.c_str(), WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!SESSION) { why = "WinHttpOpen failed (Windows error " + std::to_string(GetLastError()) + ")"; return false; }
    // the same as curl: redirects are not followed (an API answer is never a redirect)
    DWORD no = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    WinHttpSetOption(SESSION, WINHTTP_OPTION_REDIRECT_POLICY, &no, sizeof no);
    return true;
}

static std::string why(const char *what) { return std::string(what) + " failed (Windows error " + std::to_string(GetLastError()) + ")"; }

HttpResp http_request(const std::string &method, const std::string &url, const std::string &body, int timeout_s,
                      const std::string &ua_tag) {
    HttpResp r;
    if (!SESSION) { r.error = "WinHttpOpen failed"; return r; }
    std::wstring wurl = widen(url);
    URL_COMPONENTS uc;
    ZeroMemory(&uc, sizeof uc);
    uc.dwStructSize = sizeof uc;
    wchar_t host[256], path[2048];
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path; uc.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(wurl.c_str(), 0, 0, &uc)) { r.error = "bad URL"; return r; }
    HINTERNET con = WinHttpConnect(SESSION, host, uc.nPort, 0);
    if (!con) { r.error = why("WinHttpConnect"); return r; }
    const bool tls = uc.nScheme == INTERNET_SCHEME_HTTPS;
    HINTERNET req = WinHttpOpenRequest(con, widen(method).c_str(), path, nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES,
                                       tls ? WINHTTP_FLAG_SECURE : 0);
    if (!req) { r.error = why("WinHttpOpenRequest"); WinHttpCloseHandle(con); return r; }
    const int ms = timeout_s * 1000;
    WinHttpSetTimeouts(req, 15000, 15000, ms, ms);
    if (!ua_tag.empty())
        WinHttpAddRequestHeaders(req, (L"User-Agent: " + UA + widen(ua_tag)).c_str(), (DWORD)-1L, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
    const wchar_t *hdr = L"Content-Type: application/json\r\nAccept: application/json\r\n";
    BOOL ok = WinHttpSendRequest(req, hdr, (DWORD)-1L, body.empty() ? WINHTTP_NO_REQUEST_DATA : (LPVOID)body.data(),
                                 (DWORD)body.size(), (DWORD)body.size(), 0);
    if (ok) ok = WinHttpReceiveResponse(req, nullptr);
    if (!ok) { r.error = why("the request"); WinHttpCloseHandle(req); WinHttpCloseHandle(con); return r; }
    DWORD code = 0, sz = sizeof code;
    WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &code, &sz, WINHTTP_NO_HEADER_INDEX);
    r.status = (int)code;
    SYSTEMTIME d;
    DWORD dsz = sizeof d;
    if (WinHttpQueryHeaders(req, WINHTTP_QUERY_DATE | WINHTTP_QUERY_FLAG_SYSTEMTIME, WINHTTP_HEADER_NAME_BY_INDEX, &d, &dsz, WINHTTP_NO_HEADER_INDEX))
        r.date = unix_from_utc(d.wYear, d.wMonth, d.wDay, d.wHour, d.wMinute, d.wSecond);
    for (;;) {
        DWORD avail = 0;
        if (!WinHttpQueryDataAvailable(req, &avail) || !avail) break;
        std::string chunk(avail, '\0');
        DWORD got = 0;
        if (!WinHttpReadData(req, &chunk[0], avail, &got) || !got) break;
        r.body.append(chunk.data(), got);
        if (r.body.size() > HTTP_MAX_BODY) { r = HttpResp(); r.error = "the answer is too long"; break; }
    }
    WinHttpCloseHandle(req);
    WinHttpCloseHandle(con);
    return r;
}
