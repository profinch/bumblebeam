// libcurl, opened at run time: the binary runs on any distribution that has libcurl.so.4 (built against OpenSSL,
// GnuTLS or NSS alike), with no build-time version of it baked in. macOS: the system's /usr/lib/libcurl.4.dylib.
#include "net.hpp"
#include <dlfcn.h>
#include <string.h>
#include <strings.h>
#include "util.hpp"

typedef void CURL;
struct curl_slist;
typedef int CURLcode;
enum {
    OPT_URL = 10002, OPT_USERAGENT = 10018, OPT_HTTPHEADER = 10023, OPT_TIMEOUT = 13, OPT_CONNECTTIMEOUT = 78,
    OPT_NOSIGNAL = 99, OPT_PROTOCOLS = 181, OPT_WRITEFUNCTION = 20011, OPT_WRITEDATA = 10001, OPT_HEADERFUNCTION = 20079,
    OPT_HEADERDATA = 10029, OPT_POST = 47, OPT_POSTFIELDS = 10015, OPT_POSTFIELDSIZE = 60,
    INFO_RESPONSE_CODE = 0x200002, GLOBAL_DEFAULT = 3, PROTO_HTTP = 1, PROTO_HTTPS = 2,
};

static struct {
    CURLcode (*global_init)(long);
    CURL *(*easy_init)();
    CURLcode (*easy_setopt)(CURL *, int, ...);
    CURLcode (*easy_perform)(CURL *);
    CURLcode (*easy_getinfo)(CURL *, int, ...);
    const char *(*easy_strerror)(CURLcode);
    void (*easy_cleanup)(CURL *);
    curl_slist *(*slist_append)(curl_slist *, const char *);
    void (*slist_free_all)(curl_slist *);
} C;

static std::string UA;

bool http_init(const std::string &ua, std::string &why) {
    UA = ua;
    void *h = nullptr;
#ifdef __APPLE__
    for (const char *n : {"/usr/lib/libcurl.4.dylib", "libcurl.4.dylib"})       // the system's own (Secure Transport)
#else
    for (const char *n : {"libcurl.so.4", "libcurl-gnutls.so.4", "libcurl-nss.so.4", "libcurl.so"})
#endif
        if ((h = dlopen(n, RTLD_NOW | RTLD_LOCAL))) break;
    if (!h) { why = "libcurl is not installed (Debian/Ubuntu: apt install libcurl4; Fedora/RHEL: dnf install libcurl)"; return false; }
#define SYM(f, n) if (!(*(void **)&C.f = dlsym(h, n))) { why = std::string("libcurl lacks ") + n; return false; }
    SYM(global_init, "curl_global_init");
    SYM(easy_init, "curl_easy_init");
    SYM(easy_setopt, "curl_easy_setopt");
    SYM(easy_perform, "curl_easy_perform");
    SYM(easy_getinfo, "curl_easy_getinfo");
    SYM(easy_strerror, "curl_easy_strerror");
    SYM(easy_cleanup, "curl_easy_cleanup");
    SYM(slist_append, "curl_slist_append");
    SYM(slist_free_all, "curl_slist_free_all");
#undef SYM
    if (C.global_init(GLOBAL_DEFAULT) != 0) { why = "curl_global_init failed"; return false; }
    return true;
}

struct Sink { std::string *body; bool over = false; };

static size_t sink(char *p, size_t s, size_t n, void *u) {
    Sink *k = (Sink *)u;
    if (k->body->size() + s * n > HTTP_MAX_BODY) { k->over = true; return 0; }
    k->body->append(p, s * n);
    return s * n;
}

static size_t header(char *p, size_t s, size_t n, void *u) {
    const size_t len = s * n;
    if (len > 5 && strncasecmp(p, "date:", 5) == 0) {
        std::string v(p + 5, len - 5);
        *(int64_t *)u = parse_http_date(v);
    }
    return len;
}

HttpResp http_request(const std::string &method, const std::string &url, const std::string &body, int timeout_s,
                      const std::string &ua_tag) {
    HttpResp r;
    if (!C.easy_init) { r.error = "no libcurl"; return r; }
    CURL *c = C.easy_init();
    if (!c) { r.error = "curl_easy_init"; return r; }
    curl_slist *h = nullptr;
    h = C.slist_append(h, "Content-Type: application/json");
    h = C.slist_append(h, "Accept: application/json");
    Sink k{&r.body};
    C.easy_setopt(c, OPT_URL, url.c_str());
    C.easy_setopt(c, OPT_USERAGENT, (UA + ua_tag).c_str());
    C.easy_setopt(c, OPT_HTTPHEADER, h);
    C.easy_setopt(c, OPT_TIMEOUT, (long)timeout_s);
    C.easy_setopt(c, OPT_CONNECTTIMEOUT, 15L);
    C.easy_setopt(c, OPT_NOSIGNAL, 1L);
    C.easy_setopt(c, OPT_PROTOCOLS, (long)(PROTO_HTTP | PROTO_HTTPS));
    C.easy_setopt(c, OPT_WRITEFUNCTION, sink);
    C.easy_setopt(c, OPT_WRITEDATA, &k);
    C.easy_setopt(c, OPT_HEADERFUNCTION, header);
    C.easy_setopt(c, OPT_HEADERDATA, &r.date);
    if (method == "POST") {
        C.easy_setopt(c, OPT_POST, 1L);
        C.easy_setopt(c, OPT_POSTFIELDS, body.c_str());
        C.easy_setopt(c, OPT_POSTFIELDSIZE, (long)body.size());
    }
    CURLcode e = C.easy_perform(c);
    if (k.over) { r.error = "the answer is too long"; r.body.clear(); }
    else if (e != 0) r.error = C.easy_strerror(e);
    else {
        long code = 0;
        C.easy_getinfo(c, INFO_RESPONSE_CODE, &code);
        r.status = (int)code;
    }
    if (!r.status) r.date = 0;
    C.slist_free_all(h);
    C.easy_cleanup(c);
    return r;
}
