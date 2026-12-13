#include "screens.h"
#include "gfx.h"
#include "web.h"
#include <stdio.h>
#include <string.h>
#include <math.h>
#include "version.h"
#include "puzzle.h"
// the palette of the mockups (BumbleBeam tokens, bitcoin accent)
#define BG RGB(0x042548)
#define BG2 RGB(0x031d35)
#define PANEL RGB(0x0b3157)
#define FIELD RGB(0x193b55)
#define LINE RGB(0x1f4a6e)
#define LINE2 RGB(0x2b5a80)
#define ACC RGB(0xf7931a)
#define ACC2 RGB(0xffc46b)
#define ACCDK RGB(0x5a3a17)
#define YEL RGB(0xf4ce4a)
#define GRN RGB(0x00f6d2)
#define RED RGB(0xf25f5b)
#define PUR RGB(0xda68f5)
#define PURDK RGB(0x3a2a5e)
#define TXT RGB(0xffffff)
#define DIM RGB(0xcfd8e2)
#define MUT RGB(0x8ea2b8)
#define MUT2 RGB(0x62809e)
#define AREA_ACC RGB(0x3a3a2a)
static void label(const char *s, int x, int y, int al) { gfx_text(&mono10, s, x, y, MUT, al); }
static int label_w(const char *s, int x, int y) { return gfx_text(&mono10, s, x, y, MUT, GFX_L); }
// 1,003,412 -> "1,003,412"
static void commas(char *o, size_t n, long long v) {
    char t[32]; snprintf(t, sizeof t, "%lld", v < 0 ? -v : v); int l = strlen(t), k = 0; if (v < 0 && n > 1) o[k++] = '-';
    for (int i = 0; i < l && k < (int)n - 1; i++) { o[k++] = t[i]; if ((l - i - 1) % 3 == 0 && i < l - 1 && k < (int)n - 1) o[k++] = ','; }
    o[k] = 0;
}
// a hashrate as its number and unit: 368 KH/s, 1.00 MH/s
static const char *rate(double hps, char *num, size_t n) {
    if (hps >= 1e6) { snprintf(num, n, "%.2f", hps / 1e6); return "MH/s"; }
    snprintf(num, n, hps >= 1e5 ? "%.0f" : "%.1f", hps / 1e3); return "KH/s";
}
static void rate_s(double hps, char *o, size_t n) { char v[16]; const char *u = rate(hps, v, sizeof v); snprintf(o, n, "%s %s", v, u); }
static void dur(uint32_t s, char *o, size_t n) {
    if (s >= 10 * 86400) snprintf(o, n, "%ud", (unsigned)(s / 86400));   // at most 6 characters in a card: 9d 23h, then days alone
    else if (s >= 86400) snprintf(o, n, "%ud %02uh", (unsigned)(s / 86400), (unsigned)(s % 86400 / 3600));
    else if (s >= 3600) snprintf(o, n, "%uh %02um", (unsigned)(s / 3600), (unsigned)(s % 3600 / 60));
    else if (s >= 60) snprintf(o, n, "%um %02us", (unsigned)(s / 60), (unsigned)(s % 60));
    else snprintf(o, n, "%us", (unsigned)s);
}
static void ago(int s, char *o, size_t n) { if (s < 0) snprintf(o, n, "-"); else if (s < 60) snprintf(o, n, "%ds", s); else if (s < 3600) snprintf(o, n, "%dm", s / 60); else snprintf(o, n, "%dh %dm", s / 3600, s % 3600 / 60); }
static void hhmm(const scr_t *d, char *o, size_t n) { struct tm t; localtime_r(&d->now, &t); if (d->now > 1700000000) strftime(o, n, "%H:%M", &t); else snprintf(o, n, "--:--"); }
// a battery 17x9 at x, rows 7..15: the charge from 3.3 to 4.15 V (green, yellow under 40%, red under 15%); above 4.4 V it is on USB: a bolt
static void battery(int x, int mv) {
    gfx_frame(x, 7, 15, 9, DIM); gfx_rect(x + 15, 9, 2, 5, DIM);
    if (mv > 4400) { gfx_tri(x + 9, 8, x + 4, 12, x + 8, 12, ACC); gfx_tri(x + 6, 11, x + 10, 11, x + 5, 15, ACC); return; }
    float f = (mv - 3300) / 850.0f; f = f < 0 ? 0 : f > 1 ? 1 : f;
    int w = (int)lroundf(f * 11); if (w) gfx_rect(x + 2, 9, w, 5, f < .15f ? RED : f < .4f ? YEL : GRN);
}
// the header of page 1: the bee, BumbleBeam 3BMiner, the TLS lock, Wi-Fi bars, the time, the pool's state dot
static void header(const scr_t *d) {
    gfx_bee(4, 2);
    int x = 28; x += gfx_text(&sans12b, "Bumble", x, 16, TXT, GFX_L); x += gfx_text(&sans12b, "Beam", x, 16, ACC, GFX_L); gfx_text(&sans12, " 3BMiner", x, 16, MUT, GFX_L);
    // right to left, all centred on row 11 (the digits fill rows 7..15), 6 px apart:
    // the pool's dot (green the main pool, yellow the fallback, red none), the time, the battery, Wi-Fi, the TLS lock, the chip's temperature
    // in puzzle mode the dot is the puzzle's: green searching, yellow waiting (Wi-Fi, a lease, a retry), red stopped
    if (d->pz) gfx_dot(310.5f, 11.5f, 5.0f, d->pz_state == PZ_SEARCH || d->pz_state == PZ_REPORT || d->pz_state == PZ_FOUND ? GRN : d->pz_state == PZ_STOPPED ? RED : YEL);
    else gfx_dot(310.5f, 11.5f, 5.0f, !d->connected ? RED : d->fallback ? YEL : GRN);
    char t[8]; hhmm(d, t, sizeof t); int x0 = 299 - gfx_text(&mono12, t, 299, 16, TXT, GFX_R) - 6;
    if (d->bat_mv > 0) { battery(x0 - 17, d->bat_mv); x0 -= 17 + 6; }
    gfx_wifi(x0 - 11, 16, d->wifi ? d->rssi : -127, TXT, LINE2); x0 -= 11 + 6;
    if (d->tls) { gfx_lock(x0 - 7, 16, GRN); x0 -= 7 + 6; }
    if (!isnan(d->temp)) { char c[12]; snprintf(c, sizeof c, "%d\xb0", (int)lroundf(d->temp)); gfx_text(&mono12, c, x0, 16, d->temp >= 80 ? RED : d->temp >= 70 ? YEL : DIM, GFX_R); }
    gfx_hline(0, 24, 320, LINE);
}
static int tip(const scr_t *d);
// the cards along the bottom, the same on every page: n of them from x[i], a key over a value
#define CARD_Y 118
static void cards(int n, const int *x, const char *const *k, const char *const *v, const uint16_t *col, const font_t *const *f) {
    gfx_rect(0, CARD_Y, 320, GFX_H - CARD_Y, PANEL);
    for (int i = 0; i < n; i++) { if (i) gfx_vline(x[i] - 8, CARD_Y + 8, 36, LINE2); label(k[i], x[i], CARD_Y + 18, GFX_L); gfx_text(f[i], v[i], x[i], CARD_Y + 40, col[i], GFX_L); }
}
static void keys_s(double v, char *o, size_t n);
// 1 in puzzle mode: the board's keys/s big, the puzzle; slices credited and the slice's progress; uptime, the keys of
// credited slices, the last credit
static void page_pz_big(const scr_t *d) {
    gfx_fill(BG); header(d);
    char v[24], s[32];
    // keys/s in thousands, as the mining page's KH/s: 42.8 K/s (a P4's 112 K/s keeps one decimal off)
    snprintf(v, sizeof v, d->pz_rate >= 1e5 ? "%.0f" : "%.1f", d->pz_rate / 1e3);
    int w = gfx_text(&mono48, v, 10, 78, ACC, GFX_L); gfx_text(&mono14, "K/s", 16 + w, 78, MUT, GFX_L);
    int x = 12 + label_w("KEYS/S", 12, 104) + 10;
    if (d->pz_puzzle) { x += label_w("PUZZLE", x, 104) + 5; snprintf(s, sizeof s, "#%d", d->pz_puzzle); gfx_text(&mono12, s, x, 104, DIM, GFX_L); }
    gfx_vline(186, 34, 74, LINE);
    label("SLICES", 198, 46, GFX_L); commas(s, sizeof s, d->pz_slices); w = gfx_text(&mono18, s, 198, 66, TXT, GFX_L);
    if (d->pz_failed) { snprintf(s, sizeof s, "%u failed", (unsigned)d->pz_failed); gfx_text(&mono10, s, 204 + w, 66, RED, GFX_L); }
    if (d->pz_found) { label("FOUND", 198, 86, GFX_L); gfx_text(&mono14, "A KEY!", 198, 104, ACC, GFX_L); }
    else {
        label("THIS SLICE", 198, 86, GFX_L);
        snprintf(s, sizeof s, "%.0f%%", 100 * d->pz_slice); w = gfx_text(&mono14, s, 198, 104, YEL, GFX_L);
        gfx_bar(206 + w, 96, 304 - (206 + w), 6, d->pz_slice, YEL, PANEL);
    }
    char c0[24], c1[24], c2[24], a[24]; dur(d->up, c0, sizeof c0);
    if (d->pz_keys > 0) keys_s(d->pz_keys, c1, sizeof c1); else strcpy(c1, "0");
    ago(d->pz_ok_ago, a, sizeof a); snprintf(c2, sizeof c2, d->pz_ok_ago < 0 ? "%s" : "%s ago", a);
    static const int cx[3] = { 12, 118, 224 }; static const char *const k[3] = { "UPTIME", "KEYS DONE", "LAST SLICE" }; static const font_t *const f[3] = { &mono14, &mono14, &mono14 };
    const char *vv[3] = { c0, c1, c2 }; uint16_t col[3] = { TXT, TXT, d->pz_ok_ago >= 0 && d->pz_ok_ago < 600 ? GRN : MUT };
    cards(3, cx, k, vv, col, f);
}
// 1: the big number (in puzzle mode the search's)
static void page_big(const scr_t *d) {
    if (d->pz) { page_pz_big(d); return; }
    gfx_fill(BG); header(d);
    char v[16], s[48], a[24]; const char *u = rate(d->hps, v, sizeof v);
    // the number midway between the header and the line under it: HASHRATE, or once there are enough shares the pool's view,
    // BY SHARES <rate> 1H AVG
    int w = gfx_text(&mono48, v, 10, 78, ACC, GFX_L); gfx_text(&mono14, u, 16 + w, 78, MUT, GFX_L);
    if (d->share_hps > 0) { int x = 12 + label_w("BY SHARES", 12, 104) + 5; rate_s(d->share_hps, a, sizeof a); x += gfx_text(&mono12, a, x, 104, DIM, GFX_L) + 5; label_w("1H AVG", x, 104); }
    else label_w("HASHRATE", 12, 104);
    gfx_vline(186, 34, 74, LINE);
    label("ACCEPTED", 198, 46, GFX_L); commas(s, sizeof s, d->acc); gfx_text(&mono18, s, 198, 66, TXT, GFX_L);
    label("BEST", 198, 86, GFX_L); fmt_diff(d->best, s, sizeof s); w = gfx_text(&mono14, s, 198, 104, YEL, GFX_L);
    fmt_diff(d->best_ever, a, sizeof a); snprintf(s, sizeof s, "/ %s", a); gfx_text(&mono10, s, 202 + w, 104, MUT, GFX_L);
    char c0[24], c1[24], c2[24]; dur(d->up, c0, sizeof c0); fmt_diff(d->pool_diff, c1, sizeof c1); ago(d->share_ago, a, sizeof a); snprintf(c2, sizeof c2, d->share_ago < 0 ? "%s" : "%s ago", a);
    static const int cx[3] = { 12, 118, 224 }; static const char *const k[3] = { "UPTIME", "POOL DIFF", "LAST SHARE" }; static const font_t *const f[3] = { &mono14, &mono14, &mono14 };
    const char *vv[3] = { c0, c1, c2 }; uint16_t col[3] = { TXT, TXT, d->share_ago >= 0 && d->share_ago < 300 ? GRN : MUT };
    cards(3, cx, k, vv, col, f);
}
// a ring gauge: the value and its unit inside, the name under it
static void ring(int cx, int cy, float f, uint16_t c, const char *val, const char *unit, const char *name) {
    f = f < 0 ? 0 : f > 1 ? 1 : f;
    gfx_arc(cx, cy, 21, 5, 135, 405, PANEL); if (f > 0) gfx_arc(cx, cy, 21, 5, 135, 135 + 270 * f, c);
    gfx_text(&mono14, val, cx, cy + (unit[0] ? 2 : 5), TXT, GFX_C); if (unit[0]) gfx_text(&mono10, unit, cx, cy + 14, MUT, GFX_C); label(name, cx, cy + 34, GFX_C);
}
// 2: the board: chip, Wi-Fi, power, memory; the pool; uptime now and over its life, IP, firmware
static void page_board(const scr_t *d) {
    gfx_fill(BG); header(d);
    // the pool above the rings (its state is the header's dot): the address, solo or not
    // in puzzle mode the puzzle pool instead (the miner is off then): its host, the puzzle, red when stopped
    if (d->pz) {
        gfx_text(&mono12, d->pz_server[0] ? d->pz_server : "-", 10, 41, d->pz_state == PZ_STOPPED ? RED : DIM, GFX_L);
        if (d->pz_puzzle) { char p[16]; snprintf(p, sizeof p, "puzzle #%d", d->pz_puzzle); gfx_text(&mono12, p, 310, 41, MUT, GFX_R); }
    } else {
        gfx_text(&mono12, d->connected ? d->pool : "not connected", 10, 41, d->connected ? DIM : RED, GFX_L);
        if (d->connected && d->solo >= 0) gfx_text(&mono12, d->solo ? "solo" : "shared", 310, 41, MUT, GFX_R);
    }
    char v[24]; const int cy = 73, X[4] = { 40, 120, 200, 280 };
    if (!isnan(d->temp)) snprintf(v, sizeof v, "%d\xb0", (int)lroundf(d->temp)); else strcpy(v, "-");
    ring(X[0], cy, isnan(d->temp) ? 0 : d->temp / 100, isnan(d->temp) ? MUT : d->temp >= 80 ? RED : d->temp >= 70 ? YEL : GRN, v, "C", "CHIP");
    if (d->wifi) snprintf(v, sizeof v, "%d", d->rssi); else strcpy(v, "off");
    ring(X[1], cy, d->wifi ? (d->rssi + 100) / 70.0f : 0, !d->wifi || d->rssi < -78 ? RED : d->rssi < -68 ? YEL : GRN, v, "dBm", "WI-FI");
    if (d->bat_mv > 4400 || d->bat_mv <= 0) ring(X[2], cy, 1, ACC, "USB", "", "POWER");
    else { float f = (d->bat_mv - 3300) / 850.0f; f = f < 0 ? 0 : f > 1 ? 1 : f; snprintf(v, sizeof v, "%d", (int)lroundf(f * 100)); ring(X[2], cy, f, f < .15f ? RED : f < .4f ? YEL : GRN, v, "%", "BATTERY"); }
    snprintf(v, sizeof v, "%d", d->mem_free_kb);
    ring(X[3], cy, d->mem_total_kb ? (float)d->mem_free_kb / d->mem_total_kb : 0, d->mem_free_kb < 20 ? RED : d->mem_free_kb < 40 ? YEL : GRN, v, "KB", "MEMORY");
    char c0[24], c1[24]; dur(d->up, c0, sizeof c0); dur(d->up_ever ? d->up_ever : d->up, c1, sizeof c1);
    static const int cx[4] = { 10, 80, 150, 258 }; static const char *const k[4] = { "UPTIME", "LIFETIME", "IP", "FIRMWARE" }; static const font_t *const f[4] = { &mono14, &mono14, &mono12, &mono14 };
    static const uint16_t col[4] = { TXT, TXT, TXT, TXT }; const char *vv[4] = { c0, c1, d->ip[0] ? d->ip : "-", "v" FW_VERSION };
    font_t const *ff[4] = { f[0], f[1], strlen(d->ip) > 13 ? &mono10 : f[2], f[3] };   // a long IP (192.168.100.100) in the small font
    cards(4, cx, k, vv, col, ff);
}
// bitcoin's supply at a height (the subsidy halves every 210,000 blocks)
static double supply(int h) { double s = 0, sub = 50; for (int b = 0; b <= h && sub > 1e-8; b += 210000, sub /= 2) { int n = h - b + 1; s += sub * (n < 210000 ? n : 210000); } return s; }
static int tip(const scr_t *d) { return d->mp.blocks_n ? d->mp.height[0] : d->height > 0 ? d->height - 1 : 0; }   // the stratum job builds the next block
// 3: the chain, as on mempool.space: the block being searched for on the left, the last three found on the right (the newest
// next to the line), each with its height on top, the median fee and the time; under them the difficulty period (a bar:
// how far it is, the blocks and days left) and the next halving; the cards: height, difficulty, price
static void fee_s(float f, char *o, size_t n) { if (f <= 0) snprintf(o, n, "-"); else snprintf(o, n, f < 1 ? "~%.1f sat/vB" : "~%.0f sat/vB", f); }   // as mempool.space: ~3 sat/vB
static void page_blocks(const scr_t *d) {
    gfx_fill(BG);   // no header: the blocks take the top
    const int bw = 70, by = 6, bh = 46, xs[4] = { 8, 87, 163, 239 }; char s[40], a[24]; int h = tip(d);   // the dashed line at 82: 4 px either side
    double avg = d->mp.block_avg_s ? d->mp.block_avg_s : 600; bool clk = d->now > 1700000000;
    // the one being searched for: its height, the fee to get into it, when (the period's average less the time since the last)
    gfx_frame(xs[0], by, bw, bh, PUR); gfx_rect(xs[0] + 1, by + 1, bw - 2, 14, PURDK);
    if (h > 0) { commas(s, sizeof s, h + 1); gfx_text(&mono12, s, xs[0] + bw / 2, by + 12, PUR, GFX_C); }
    fee_s(d->mp.next_fee > 0 ? d->mp.next_fee : d->mp.fees_ok ? d->mp.fee_fast : 0, s, sizeof s); gfx_text(&mono10, s, xs[0] + bw / 2, by + 28, TXT, GFX_C);
    if (d->mp.blocks_n && clk) { int eta = (int)lround((avg - (d->now - d->mp.time[0])) / 60); snprintf(s, sizeof s, "in ~%d min", eta < 1 ? 1 : eta); } else strcpy(s, "-");
    gfx_text(&mono10, s, xs[0] + bw / 2, by + 41, DIM, GFX_C);
    gfx_vdash(82, by - 2, bh + 4, MUT2, 2, 3);
    for (int i = 0; i < 3; i++) {
        int X = xs[i + 1]; gfx_rect(X, by, bw, bh, i ? PANEL : ACCDK); gfx_rect(X, by, bw, 15, i ? LINE2 : ACC);
        if (i < d->mp.blocks_n) {
            commas(s, sizeof s, d->mp.height[i]); gfx_text(&mono12, s, X + bw / 2, by + 12, i ? TXT : BG, GFX_C);
            fee_s(d->mp.fee[i], s, sizeof s); gfx_text(&mono10, s, X + bw / 2, by + 28, i ? DIM : TXT, GFX_C);
            if (clk) { ago((int)(d->now - d->mp.time[i]), a, sizeof a); snprintf(s, sizeof s, "%s ago", a); gfx_text(&mono10, s, X + bw / 2, by + 41, i ? MUT : ACC2, GFX_C); }
        } else gfx_text(&mono10, "-", X + bw / 2, by + 30, MUT, GFX_C);
    }
    if (h > 0) {
        // the difficulty period: 2016 blocks, it ends at the next multiple; this group midway between the blocks and the cards
        const int y1 = (by + bh + CARD_Y) / 2 - 8, y2 = y1 + 24;   // text tops 9 over the baseline; 5 px either side of the bar
        int left = (h / 2016 + 1) * 2016 - h; float f = 1 - left / 2016.0f;
        int x = 10 + label_w("EPOCH", 10, y1) + 4; snprintf(s, sizeof s, "%.0f%%", f * 100); gfx_text(&mono12, s, x, y1, ACC, GFX_L);
        commas(a, sizeof a, left); snprintf(s, sizeof s, "%s blocks", a); gfx_text(&mono10, s, 160, y1, MUT, GFX_C);
        snprintf(s, sizeof s, "~%.1f days", left * avg / 86400); gfx_text(&mono10, s, 310, y1, MUT, GFX_R);
        gfx_bar(10, y1 + 6, 300, 4, f, ACC, FIELD);
        int hl = (h / 210000 + 1) * 210000 - h;
        x = 10 + label_w("HALVING", 10, y2) + 4; commas(a, sizeof a, hl); snprintf(s, sizeof s, "%s blocks", a); gfx_text(&mono12, s, x, y2, DIM, GFX_L);
        snprintf(s, sizeof s, "~%.0f days", hl * avg / 86400); gfx_text(&mono10, s, 310, y2, MUT, GFX_R);
    }
    char c0[24] = "-", c1[24] = "-", c2[32] = "-";
    if (h > 0) commas(c0, sizeof c0, h);
    if (d->net_diff > 0) fmt_diff(d->net_diff, c1, sizeof c1);
    if (d->mp.price_ok) { commas(a, sizeof a, (long long)llround(d->mp.usd)); snprintf(c2, sizeof c2, "$%s", a); }
    static const int cx[3] = { 12, 118, 224 }; static const char *const k[3] = { "HEIGHT", "DIFFICULTY", "PRICE" }; static const font_t *const f[3] = { &mono14, &mono14, &mono14 };
    static const uint16_t col[3] = { TXT, TXT, GRN }; const char *vv[3] = { c0, c1, c2 };   // the price in the colour of page 1's fresh share
    cards(3, cx, k, vv, col, f);
}
// 4: the price of the chosen coin (Settings - Device): its last 24 h as a chart, cards under it
static void usd_s(double v, char *o, size_t n) {   // $47,590 / $1,456.37 / $0.004698: four significant digits under a dollar
    char a[24];
    if (v >= 1000) { commas(a, sizeof a, llround(v)); snprintf(o, n, "$%s", a); }
    else if (v >= 1) snprintf(o, n, "$%.2f", v);
    else { int dp = v > 0 ? 3 - (int)floor(log10(v)) : 2; snprintf(o, n, "$%.*f", dp > 8 ? 8 : dp, v); }
}
static void big_usd(double v, char *o, size_t n) { if (v >= 1e12) snprintf(o, n, "$%.2fT", v / 1e12); else if (v >= 1e9) snprintf(o, n, "$%.1fB", v / 1e9); else if (v >= 1e6) snprintf(o, n, "$%.1fM", v / 1e6); else snprintf(o, n, "$%.0fK", v / 1e3); }
static void page_price(const scr_t *d) {
    gfx_fill(BG2); char s[40]; bool btc = d->mp.coin == 0; const char *sym = MP_COINS[d->mp.coin].sym;
    int x = 8 + gfx_text(&mono12, sym, 8, 18, ACC, GFX_L); gfx_text(&mono12, "/ USD", x + 7, 18, MUT, GFX_L);
    hhmm(d, s, sizeof s); gfx_text(&mono12, s, 312, 18, TXT, GFX_R);
    if (!d->mp.price_ok) { gfx_text(&mono14, "waiting for the price", 160, 70, MUT, GFX_C); gfx_text(&mono10, btc ? "mempool.bumblebeam.org" : "coingecko.com", 160, 88, MUT2, GFX_C); }
    else {
        usd_s(d->mp.usd, s, sizeof s); gfx_text(&mono32, s, 8, 56, TXT, GFX_L);
        if (d->mp.usd_24h > 0) {
            double ch = (d->mp.usd / d->mp.usd_24h - 1) * 100; bool up = ch >= 0; uint16_t c = up ? GRN : RED;
            snprintf(s, sizeof s, "%+.2f%%", ch); int w = gfx_text(&mono14, s, 312, 46, c, GFX_R);
            int tx = 312 - w - 16; if (up) gfx_tri(tx, 46, tx + 6, 36, tx + 12, 46, c); else gfx_tri(tx, 36, tx + 6, 46, tx + 12, 36, c);
            label("24H", 312, 58, GFX_R);
        }
        if (d->mp.chart_n >= 2) {   // as on the board's page: the accent line, its area fading down, both fading at the sides
            float lo = d->mp.chart[0], hi = lo; for (int i = 1; i < d->mp.chart_n; i++) { if (d->mp.chart[i] < lo) lo = d->mp.chart[i]; if (d->mp.chart[i] > hi) hi = d->mp.chart[i]; }
            float pad = (hi - lo) * .08f + hi * 1e-4f; gfx_spark_fade(0, 64, 320, 52, d->mp.chart, d->mp.chart_n, lo - pad, hi + pad, ACC, 90);
        }
    }
    // cards: MCAP first everywhere; bitcoin then a plain transfer's cost now (the fastest fee for ~140 vB) and the block the
    // miner works on; another coin (its chain is not bitcoin's) the day's low and high from its hourly chart
    char v0[24] = "-", v1[24] = "-", v2[24] = "-"; int h = tip(d);
    if (d->mp.price_ok) {
        if (btc) {
            if (h > 0) big_usd(supply(h) * d->mp.usd, v0, sizeof v0);
            if (d->mp.fees_ok && d->mp.fee_fast > 0) { double fee = d->mp.fee_fast * 140.0 * d->mp.usd / 1e8; snprintf(v1, sizeof v1, fee >= 10 ? "$%.0f" : fee >= .01 ? "$%.2f" : "$%.3f", fee); }
            if (h > 0) commas(v2, sizeof v2, h);
        } else {
            if (d->mp.mcap > 0) big_usd(d->mp.mcap, v0, sizeof v0);
            if (d->mp.chart_n >= 2) {
                float lo = d->mp.chart[0], hi = lo; for (int i = 1; i < d->mp.chart_n; i++) { if (d->mp.chart[i] < lo) lo = d->mp.chart[i]; if (d->mp.chart[i] > hi) hi = d->mp.chart[i]; }
                usd_s(lo, v1, sizeof v1); usd_s(hi, v2, sizeof v2);
            }
        }
    }
    static const int cx[3] = { 12, 118, 224 }; static const font_t *const f[3] = { &mono14, &mono14, &mono14 }; static const uint16_t col[3] = { TXT, TXT, TXT };
    const char *k[3] = { "MCAP", btc ? "TX FEE" : "24H LOW", btc ? "BLOCK" : "24H HIGH" }, *vv[3] = { v0, v1, v2 };
    cards(3, cx, k, vv, col, f);
}
// ---- puzzle mode: the whole pool's speed as a speedometer in the look of puzzle.bumblebeam.org's gauge
// (ui/components/gauge.js): a 240-degree arc on a log scale 1M..100T keys/s, a thin needle, a ring hub, the reading
// under it, four corner figures. One colour, the accent, as the board's page draws the pool's small one
static void blendp(int x, int y, uint16_t c, int a) {
    if ((unsigned)x >= GFX_W || (unsigned)y >= GFX_H || a <= 0) return;
    uint16_t *p = &gfx_fb[y * GFX_W + x]; if (a >= 255) { *p = c; return; }
    uint32_t b = *p, r = ((c >> 11) * a + (b >> 11) * (255 - a)) / 255, g = (((c >> 5) & 63) * a + ((b >> 5) & 63) * (255 - a)) / 255, bl = ((c & 31) * a + (b & 31) * (255 - a)) / 255;
    *p = r << 11 | g << 5 | bl;
}
static void tri_aa(float x0, float y0, float x1, float y1, float x2, float y2, uint16_t c) {   // 4x4 samples a pixel
    int mx = floorf(fminf(x0, fminf(x1, x2))), Mx = ceilf(fmaxf(x0, fmaxf(x1, x2))), my = floorf(fminf(y0, fminf(y1, y2))), My = ceilf(fmaxf(y0, fmaxf(y1, y2)));
    for (int y = my; y <= My; y++) for (int x = mx; x <= Mx; x++) {
        int n = 0;
        for (int k = 0; k < 16; k++) {
            float px_ = x + (k % 4 + .5f) / 4, py_ = y + (k / 4 + .5f) / 4;
            float d0 = (x1 - x0) * (py_ - y0) - (y1 - y0) * (px_ - x0), d1 = (x2 - x1) * (py_ - y1) - (y2 - y1) * (px_ - x1), d2 = (x0 - x2) * (py_ - y2) - (y0 - y2) * (px_ - x2);
            n += (d0 >= 0 && d1 >= 0 && d2 >= 0) || (d0 <= 0 && d1 <= 0 && d2 <= 0);
        }
        blendp(x, y, c, n * 255 / 16);
    }
}
static void line_aa(float x0, float y0, float x1, float y1, float w, uint16_t c) {
    float dx = x1 - x0, dy = y1 - y0, l = sqrtf(dx * dx + dy * dy), nx = -dy / l * w / 2, ny = dx / l * w / 2;
    tri_aa(x0 + nx, y0 + ny, x1 + nx, y1 + ny, x1 - nx, y1 - ny, c); tri_aa(x0 + nx, y0 + ny, x1 - nx, y1 - ny, x0 - nx, y0 - ny, c);
}
#define GCX 160.0f
#define GCY 84.0f
#define GR 74.0f
#define GW 6.0f
static void gpt(float a, float r, float *x, float *y) { float t = a * (float)M_PI / 180; *x = GCX + r * sinf(t); *y = GCY - r * cosf(t); }   // a: 0 at the top, clockwise
// keys/s as the pool writes them: 19.5K, 8.39G
static void keys_s(double v, char *o, size_t n) {
    static const char U[] = " KMGTP"; int u = 0; while (v >= 1000 && u < 5) { v /= 1000; u++; }
    if (!u) snprintf(o, n, "%.0f", v); else snprintf(o, n, v >= 100 ? "%.0f%c" : v >= 10 ? "%.1f%c" : "%.2f%c", v, U[u]);
}
static void page_puzzle(const scr_t *d) {
    gfx_fill(BG);
    const float lo = 6, hi = 14;   // 10^6 .. 10^14 keys/s
    float f = d->pz_pool_ok && d->pz_pool_speed > 1e6 ? (log10f(d->pz_pool_speed) - lo) / (hi - lo) : 0; if (f > 1) f = 1;
    const bool idle = f <= 0;
    gfx_arc(GCX, GCY, GR, GW, 150, 390, LINE);                         // the track: plain and faint
    if (!idle) gfx_arc(GCX, GCY, GR, GW, 150, 150 + 240 * f, ACC);    // the bar: one colour
    static const char *const tl[9] = { "1M", "10M", "100M", "1G", "10G", "100G", "1T", "10T", "100T" };
    for (int k = 0; k <= 8; k++) {
        float a = -120 + 240 * k / 8.0f, x0, y0, x1, y1, lx, ly; gpt(a, GR - 13, &x0, &y0); gpt(a, GR - 7, &x1, &y1); gpt(a, GR - 25, &lx, &ly);
        line_aa(x0, y0, x1, y1, 1.5f, MUT2); gfx_text(&mono10, tl[k], (int)lroundf(lx), (int)lroundf(ly) + 4, MUT, GFX_C);
    }
    { float a = -120 + 240 * (idle ? 0 : f), t = a * (float)M_PI / 180, sn = sinf(t), cs = cosf(t), tx, ty; gpt(a, GR - 14, &tx, &ty);
      const uint16_t nc = idle ? MUT : ACC;
      tri_aa(GCX - 3 * cs, GCY - 3 * sn, tx, ty, GCX + 3 * cs, GCY + 3 * sn, nc);
      gfx_dot(GCX, GCY, 6, nc); gfx_dot(GCX, GCY, 4, BG); }
    // no data: the labels stay, the values are simply not drawn (as the board's page)
    char v[24];
    if (d->pz_pool_ok && d->pz_pool_speed > 0) { keys_s(d->pz_pool_speed, v, sizeof v); gfx_text(&mono18, v, (int)GCX, (int)GCY + 50, TXT, GFX_C); }
    label("POOL KEYS/S", (int)GCX, (int)GCY + 70, GFX_C);
    label("THIS BOARD", 8, 18, GFX_L); if (d->pz_rate > 0) { keys_s(d->pz_rate, v, sizeof v); gfx_text(&mono14, v, 8, 36, TXT, GFX_L); }
    label("SEARCHING", 312, 18, GFX_R); if (d->pz_pool_ok) { snprintf(v, sizeof v, "%d", d->pz_pool_active); gfx_text(&mono14, v, 312, 36, TXT, GFX_R); }
    if (d->pz_found) { label("FOUND", 8, 146, GFX_L); gfx_text(&mono14, "A KEY!", 8, 164, ACC, GFX_L); }
    else { label("SLICE", 8, 146, GFX_L); if (d->pz_rate > 0) { snprintf(v, sizeof v, "%.0f%%", 100 * d->pz_slice); gfx_text(&mono14, v, 8, 164, TXT, GFX_L); } }
    label("PUZZLE", 312, 146, GFX_R); if (d->pz_puzzle) { snprintf(v, sizeof v, "#%d", d->pz_puzzle); gfx_text(&mono14, v, 312, 164, TXT, GFX_R); }
}
int scr_pages(bool puzzle) { return SCR_PAGES + (puzzle ? 1 : 0); }
void scr_draw(int page, const scr_t *d) {
    switch (page) { case 1: page_board(d); break; case 2: page_blocks(d); break; case 3: page_price(d); break; case SCR_PZ_PAGE: page_puzzle(d); break; default: page_big(d); }
}
