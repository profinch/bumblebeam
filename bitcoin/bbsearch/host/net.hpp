// HTTPS requests: libcurl on Linux and macOS (loaded at run time: any libcurl.so.4, the system's on a Mac), WinHTTP on Windows (the system's own TLS and
// certificate store).
#pragma once
#include <stdint.h>
#include <string>

struct HttpResp {
    int status = 0;              // 0: no answer (network, TLS, timeout): `error` says why
    std::string body, error;
    int64_t date = 0;            // the answer's Date header (unix), 0 if none
};

static const size_t HTTP_MAX_BODY = 4 << 20;   // a longer answer is cut off as no answer

// false with the reason if HTTPS cannot work here (Linux: no libcurl)
bool http_init(const std::string &user_agent, std::string &why);
// ua_tag: after the User-Agent of http_init (the processor's requests: " (cpu)")
HttpResp http_request(const std::string &method, const std::string &url, const std::string &json_body, int timeout_s = 30,
                      const std::string &ua_tag = "");
