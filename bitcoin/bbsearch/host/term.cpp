#include "term.hpp"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <algorithm>
#include <atomic>
#include <mutex>
#ifdef _WIN32
#include <windows.h>
#ifndef ENABLE_VIRTUAL_TERMINAL_PROCESSING
#define ENABLE_VIRTUAL_TERMINAL_PROCESSING 0x0004
#endif
#else
#include <signal.h>
#include <sys/ioctl.h>
#include <unistd.h>
#endif

static std::mutex g_m;
static std::atomic<bool> g_live{false};
static std::vector<std::string> g_lines, g_drawn;   // wanted; on the screen now (as cut), the cursor at the last one's end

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
static volatile sig_atomic_t g_cont = 0;
static void on_cont(int) { g_cont = 1; }
// Ctrl-Z: the shell gets its cursor back
static void on_tstp(int) {
    if (write(1, "\x1b[?25h", 6) < 0) {}
    kill(getpid(), SIGSTOP);
}
void term_restore() {}
// in the background the terminal is the shell's: only lines then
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
    signal(SIGTSTP, on_tstp);
    signal(SIGCONT, on_cont);       // stopped (Ctrl-Z) and going on: the shell wrote below our lines, they stay where they are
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
#ifndef _WIN32
    if (g_cont) { g_cont = 0; if (!g_drawn.empty()) { g_drawn.clear(); return "\r\n"; } }
#endif
    if (g_drawn.empty()) return "";
    // (not cleared first: the new text goes over the old, so nothing flickers)
    // a window made narrower since may have wrapped them (many terminals do, xterm does not): never more rows than were
    // drawn, so a piece of a live line may stay on the screen but no line of the log is erased
    const size_t rows = g_drawn.size();
    g_drawn.clear();
    return "\r" + (rows > 1 ? "\x1b[" + std::to_string(rows - 1) + "A" : std::string());
}

static std::string draw(int width, int height) {
    if (g_lines.empty() || !can_draw()) return "\x1b[J\x1b[?25h";
    std::string s = "\x1b[?25l";              // the cursor would blink over them
    // more devices than the window has rows: the last lines (the total is the last)
    const size_t most = (size_t)std::max(1, height - 2), from = g_lines.size() > most ? g_lines.size() - most : 0;
    for (size_t i = from; i < g_lines.size(); i++) {
        const size_t n = upto(g_lines[i], (size_t)std::max(1, width - 1));
        g_drawn.push_back(g_lines[i].substr(0, n) + (n < g_lines[i].size() ? TERM_END : ""));
        s += (i > from ? "\n" : "") + g_drawn.back() + "\x1b[K";
    }
    return s + "\x1b[J";
}

// broken between words, the rest indented under the text (after "12:00:00  ", or a header's name)
static std::string wrapped(const std::string &s, int width) {
    const size_t w = (size_t)std::max(40, width - 1), ind = 10;
    std::string out, l = s;
    while (term_len(l) > w) {
        const size_t e = upto(l, w);
        size_t p = l.rfind(' ', e);
        if (p == std::string::npos || p <= ind) p = l.find(' ', e);      // a word longer than the line: left to the terminal
        if (p == std::string::npos) break;
        out += l.substr(0, p) + "\x1b[K\n";
        l = std::string(ind, ' ') + l.substr(p + 1);
    }
    return out + l;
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

void term_start() {
    std::lock_guard<std::mutex> l(g_m);
    const char *no = getenv("NO_COLOR");
    if (!g_live && open_term()) { g_color = !no || !*no; g_live = true; }
}

bool term_live() { return g_live; }

int term_width() {
    int w = 80, h = 25;
    if (g_live) size_of(w, h);
    return w;
}

void term_set(const std::vector<std::string> &lines) {
    std::lock_guard<std::mutex> l(g_m);
    if (!g_live) return;
    int w = 80, h = 25;
    size_of(w, h);
    g_lines = lines;
    std::string s = erase();
    put(s + draw(w, h));
}

void term_line(const std::string &t) {
    std::lock_guard<std::mutex> l(g_m);
    if (!g_live) { put(t + "\n"); return; }
    int w = 80, h = 25;
    size_of(w, h);
    std::string s = erase();
    s += wrapped(t, w) + "\x1b[K\n";
    put(s + draw(w, h));
}

void term_end() {
    std::lock_guard<std::mutex> l(g_m);
    if (!g_live) return;
    put(erase() + "\x1b[J\x1b[?25h");
    g_lines.clear();
    g_live = false;
}
