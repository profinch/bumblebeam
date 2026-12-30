#include "term.hpp"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <mutex>
#include <thread>
#ifdef _WIN32
#include <windows.h>
#ifndef ENABLE_VIRTUAL_TERMINAL_PROCESSING
#define ENABLE_VIRTUAL_TERMINAL_PROCESSING 0x0004
#endif
#else
#include <errno.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <unistd.h>
#endif

static std::mutex g_m;
static std::atomic<bool> g_live{false};
static std::vector<std::string> g_lines, g_drawn;   // wanted; on the screen now (as cut), the cursor at the last one's end
static size_t g_rows = 0;                             // rows drawn last, and the window's width then
static int g_width = 0;
static std::atomic<bool> g_hidden{false};             // the cursor is

#ifdef _WIN32
static HANDLE g_out = nullptr;
static DWORD g_out_mode = 0;
void term_restore() {
    if (!g_out) return;
    CONSOLE_CURSOR_INFO c;
    if (GetConsoleCursorInfo(g_out, &c)) { c.bVisible = TRUE; SetConsoleCursorInfo(g_out, &c); }
    SetConsoleMode(g_out, g_out_mode);
}
static bool can_draw() { return true; }
static bool went_on() { return false; }
static void size_of(int &w, int &h) {
    CONSOLE_SCREEN_BUFFER_INFO i;
    if (!GetConsoleScreenBufferInfo(g_out, &i)) return;
    w = std::min<int>(i.dwSize.X, i.srWindow.Right - i.srWindow.Left + 1);
    h = i.srWindow.Bottom - i.srWindow.Top + 1;
}
static bool open_term() {
    HANDLE o = GetStdHandle(STD_OUTPUT_HANDLE);
    DWORD m;
    if (!GetConsoleMode(o, &m)) return false;
    if (!SetConsoleMode(o, m | ENABLE_PROCESSED_OUTPUT | ENABLE_WRAP_AT_EOL_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING)) return false;   // before Windows 10
    g_out_mode = m;
    g_out = o;
    atexit(term_restore);
    return true;
}
#else
static std::atomic<bool> g_cont{false};
static void on_cont(int) { g_cont = true; }
static bool went_on() { return g_cont.exchange(false); }
static void handle(int sig, void (*f)(int)) {
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = f;
    sa.sa_flags = SA_RESTART;
    sigemptyset(&sa.sa_mask);
    sigaction(sig, &sa, nullptr);
}
static bool ignored(int sig) {
    struct sigaction sa;
    return sigaction(sig, nullptr, &sa) == 0 && sa.sa_handler == SIG_IGN;
}
// for signal handlers: never waits (a terminal stopped by Ctrl-S, or a dead ssh link: not written then)
static void show_cursor(const char *s = "\x1b[?25h") {
    if (!g_hidden.exchange(false)) return;
    fd_set f;
    FD_ZERO(&f);
    FD_SET(1, &f);
    struct timeval now = {0, 0};
    if (select(2, nullptr, &f, nullptr, &now) == 1 && write(1, s, strlen(s)) < 0) {}
}
// Ctrl-Z: the shell gets its cursor back, then the system's own stop. Not SIGSTOP: with no shell above to go on with it
// (screen -dm, ssh -t host bbsearch) the system drops a Ctrl-Z, but SIGSTOP would end the mining for good
static void on_tstp(int) {
    const int e = errno;
    show_cursor();
    handle(SIGTSTP, SIG_DFL);
    raise(SIGTSTP);
    sigset_t t, old;
    sigemptyset(&t);
    sigaddset(&t, SIGTSTP);
    pthread_sigmask(SIG_UNBLOCK, &t, &old);     // stops here
    pthread_sigmask(SIG_SETMASK, &old, nullptr);
    handle(SIGTSTP, on_tstp);
    errno = e;
}
// SIGQUIT or a crash: the cursor back, then what the signal does
static void on_fatal(int sig) {
    show_cursor();
    handle(sig, SIG_DFL);
    raise(sig);
}
void term_restore() { show_cursor("\x1b[?25h\n"); }
// in the background the terminal is the shell's: only plain lines then
static bool can_draw() { return tcgetpgrp(1) == getpgrp(); }
static void size_of(int &w, int &h) {
    struct winsize s;
    if (ioctl(1, TIOCGWINSZ, &s) != 0) return;
    if (s.ws_col) w = s.ws_col;
    if (s.ws_row) h = s.ws_row;
}
static bool open_term() {
    const char *t = getenv("TERM");
    if (!isatty(1) || !t || !*t || !strcmp(t, "dumb")) return false;
    if (tcgetpgrp(1) < 0) return false;     // not this session's terminal (setsid, a service's tty): never in its foreground
    if (!ignored(SIGTSTP)) handle(SIGTSTP, on_tstp);
    for (int s : {SIGQUIT, SIGABRT, SIGSEGV, SIGBUS, SIGFPE, SIGILL}) if (!ignored(s)) handle(s, on_fatal);
    handle(SIGCONT, on_cont);       // stopped (Ctrl-Z) and going on: the shell wrote below our lines, they stay where they are
    return true;
}
#endif

static bool g_color = false;
static bool mark(char c) { return c >= 1 && c <= 4; }
// the bytes of s up to its n-th visible character
static size_t upto(const std::string &s, size_t n) {
    size_t i = 0;
    for (; i < s.size(); i++) if (!mark(s[i]) && n-- == 0) break;
    return i;
}
size_t term_len(const std::string &s) { return (size_t)std::count_if(s.begin(), s.end(), [](char c) { return !mark(c); }); }
static std::string paint(const std::string &s) {
    static const char *C[] = {"\x1b[90m", "\x1b[32m", "\x1b[91m", "\x1b[0m"};
    std::string o;
    for (char c : s) if (!mark(c)) o += c; else if (g_color) o += C[c - 1];
    return o;
}

static std::string erase() {
    if (went_on() && !g_drawn.empty()) { g_drawn.clear(); return "\r\n"; }
    if (g_drawn.empty()) return "";
    // (not cleared first: the new text goes over the old, so nothing flickers)
    // a window made narrower since may have wrapped them (many terminals do, xterm does not): never more rows than were
    // drawn, so a piece of a live line may stay on the screen but no line of the log is erased
    const size_t rows = g_drawn.size();
    g_drawn.clear();
    return "\r" + (rows > 1 ? "\x1b[" + std::to_string(rows - 1) + "A" : std::string());
}

static std::string draw(int width, int height) {
    if (g_lines.empty()) { g_hidden = false; g_rows = 0; return "\x1b[J\x1b[?25h"; }
    g_hidden = true;
    std::string s = "\x1b[?25l";              // the cursor would blink over them
    // more devices than the window has rows: the last lines (the total is the last)
    const size_t most = (size_t)std::max(1, height - 2), from = g_lines.size() > most ? g_lines.size() - most : 0;
    for (size_t i = from; i < g_lines.size(); i++) {
        const size_t n = upto(g_lines[i], (size_t)std::max(1, width - 1));
        g_drawn.push_back(g_lines[i].substr(0, n) + (n < g_lines[i].size() ? TERM_END : ""));
        s += (i > from ? "\n" : "") + g_drawn.back() + "\x1b[K";
    }
    // the rest of the screen only when something of ours may be on it (a selection there would be lost)
    const bool below = g_drawn.size() < g_rows || width != g_width;
    g_rows = g_drawn.size();
    g_width = width;
    return below ? s + "\x1b[J" : s;
}

// broken between words, the rest indented under the text (after "12:00:00  ", or a header's name)
static std::string wrapped(const std::string &s, int width, const char *eol) {
    const size_t w = (size_t)std::max(40, width - 1), ind = 10;
    std::string out, l = s;
    while (term_len(l) > w) {
        const size_t e = upto(l, w);
        size_t p = l.rfind(' ', e);
        if (p == std::string::npos || p <= ind) p = l.find(' ', e);      // a word longer than the line: left to the terminal
        if (p == std::string::npos) break;
        out += l.substr(0, p) + eol;
        l = std::string(ind, ' ') + l.substr(p + 1);
    }
    return out + l + eol;
}

static void put(const std::string &s) {
    std::string p = paint(s);
#ifdef _WIN32
    // to a console in one write: the C library's go out in pieces, and each shows
    if (g_live) {
        std::string q;
        for (char c : p) { if (c == '\n') q += '\r'; q += c; }
        DWORD n;
        fflush(stdout);
        WriteFile(g_out, q.data(), (DWORD)q.size(), &n, nullptr);
        return;
    }
#endif
    fwrite(p.data(), 1, p.size(), stdout);
    fflush(stdout);
}

// in the background: what was drawn is the shell's now, nothing is erased; the cursor shown if it was left hidden
static std::string leave() {
    went_on();
    g_drawn.clear();
    return g_hidden.exchange(false) ? "\x1b[?25h" : "";
}

// the live lines' own thread (term_draw): a terminal that takes nothing (Ctrl-S, a dead ssh link, a selection in a Windows
// console) holds it up, not the thread that watches the devices. Never freed: the thread may outlive the statics
struct Drawer { std::mutex m; std::condition_variable cv; std::vector<std::string> next; std::string line; bool has = false, busy = false; };
static Drawer &drawer() { static Drawer *d = new Drawer; return *d; }
static void frame();
static void emit(const std::string &t);
static void draw_loop() {
#ifndef _WIN32
    sigset_t all;
    sigfillset(&all);
    for (int s : {SIGABRT, SIGSEGV, SIGBUS, SIGFPE, SIGILL}) sigdelset(&all, s);
    pthread_sigmask(SIG_BLOCK, &all, nullptr);
#endif
    Drawer &d = drawer();
    while (true) {
        { std::unique_lock<std::mutex> l(d.m); d.cv.wait(l, [&] { return d.has || !g_live; }); }
        std::lock_guard<std::mutex> l(g_m);
        if (!g_live) return;
        std::string line;
        {
            std::lock_guard<std::mutex> n(d.m);
            if (!d.has) continue;               // term_set came first: its lines are the newer
            d.has = false;
            g_lines.swap(d.next);
            line.swap(d.line);
        }
        if (line.empty()) frame(); else emit(line);
        std::lock_guard<std::mutex> n(d.m);
        d.busy = false;
    }
}
// the lines waiting for that thread are dropped (newer ones come), the line above them is not (g_m held)
static void drop_next() {
    Drawer &d = drawer();
    std::string line;
    {
        std::lock_guard<std::mutex> n(d.m);
        d.has = d.busy = false;
        line.swap(d.line);
    }
    if (!line.empty()) emit(line);
}

void term_start() {
    std::lock_guard<std::mutex> l(g_m);
    const char *no = getenv("NO_COLOR");
    if (!g_live && open_term()) { g_color = !no || !*no; g_live = true; std::thread(draw_loop).detach(); }
}

bool term_front() { return g_live && can_draw(); }

bool term_live() { return g_live; }

int term_width() {
    int w = 80, h = 25;
    if (g_live) size_of(w, h);
    return w;
}

// g_lines on the screen (g_m held)
static void frame() {
    if (!can_draw()) { const std::string s = leave(); if (!s.empty()) put(s); return; }
    int w = 80, h = 25;
    size_of(w, h);
    const std::string s = erase();
    put(s + draw(w, h));
}

void term_set(const std::vector<std::string> &lines) {
    std::lock_guard<std::mutex> l(g_m);
    if (!g_live) return;
    drop_next();
    g_lines = lines;
    frame();
}

bool term_draw(const std::vector<std::string> &lines, const std::string &line) {
    if (!g_live) return true;
    Drawer &d = drawer();
    std::lock_guard<std::mutex> n(d.m);
    if (d.busy) return false;
    d.next = lines;
    d.line = line;
    d.has = d.busy = true;
    d.cv.notify_one();
    return true;
}

void term_line(const std::string &t) {
    std::lock_guard<std::mutex> l(g_m);
    emit(t);
}

static void emit(const std::string &t) {
    if (!g_live) { put(t + "\n"); return; }
    int w = 80, h = 25;
    size_of(w, h);
    if (!can_draw()) { put(leave() + wrapped(t, w, "\n")); return; }
    std::string s = erase();
    s += wrapped(t, w, "\x1b[K\n");
    put(s + draw(w, h));
}

void term_end() {
    std::lock_guard<std::mutex> l(g_m);
    if (!g_live) return;
    drop_next();
    put(can_draw() ? erase() + "\x1b[J\x1b[?25h" : leave());
    g_hidden = false;
    g_lines.clear();
    g_live = false;
    drawer().cv.notify_one();
}
