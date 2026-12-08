#include "screens.h"
#include "gfx.h"
#include "web.h"
#include <stdio.h>
#include <string.h>
#include <math.h>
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
    if (s >= 86400) snprintf(o, n, "%ud %02uh", (unsigned)(s / 86400), (unsigned)(s % 86400 / 3600));
    else if (s >= 3600) snprintf(o, n, "%uh %02um", (unsigned)(s / 3600), (unsigned)(s % 3600 / 60));
    else if (s >= 60) snprintf(o, n, "%um %02us", (unsigned)(s / 60), (unsigned)(s % 60));
    else snprintf(o, n, "%us", (unsigned)s);
}
static void ago(int s, char *o, size_t n) { if (s < 0) snprintf(o, n, "-"); else if (s < 60) snprintf(o, n, "%ds", s); else if (s < 3600) snprintf(o, n, "%dm", s / 60); else snprintf(o, n, "%dh %dm", s / 3600, s % 3600 / 60); }
static void hhmm(const scr_t *d, char *o, size_t n) { struct tm t; localtime_r(&d->now, &t); if (d->now > 1700000000) strftime(o, n, "%H:%M", &t); else snprintf(o, n, "--:--"); }
// the header of page 1: the bee, BumbleBeam 3BMiner, the TLS lock, Wi-Fi bars, the time
static void header(const scr_t *d) {
    gfx_bee(4, 2);
    int x = 28; x += gfx_text(&sans12b, "Bumble", x, 16, TXT, GFX_L); x += gfx_text(&sans12b, "Beam", x, 16, ACC, GFX_L); gfx_text(&sans12, " 3BMiner", x, 16, MUT, GFX_L);
    char t[8]; hhmm(d, t, sizeof t); gfx_text(&mono12, t, 314, 16, TXT, GFX_R);
    gfx_wifi(260, 15, d->wifi ? d->rssi : -127, TXT, LINE2); if (d->tls) gfx_lock(246, 15, GRN);
    gfx_hline(0, 24, 320, LINE);
}
// 1: the big number
static void page_big(const scr_t *d) {
    gfx_fill(BG); header(d);
    char v[16], s[48], a[24]; const char *u = rate(d->hps, v, sizeof v);
    int w = gfx_text(&mono48, v, 10, 86, ACC, GFX_L); gfx_text(&mono14, u, 16 + w, 86, MUT, GFX_L);
    if (d->avg1h_hps > 0) { rate_s(d->avg1h_hps, a, sizeof a); snprintf(s, sizeof s, "HASHRATE \xb7 1H AVG %s", a); } else snprintf(s, sizeof s, "HASHRATE");
    label(s, 12, 104, GFX_L);
    gfx_vline(206, 34, 72, LINE);
    label("ACCEPTED", 218, 46, GFX_L); commas(s, sizeof s, d->acc); gfx_text(&mono18, s, 218, 66, TXT, GFX_L);
    label("BEST", 218, 86, GFX_L); fmt_diff(d->best, s, sizeof s); w = gfx_text(&mono14, s, 218, 104, YEL, GFX_L);
    fmt_diff(d->best_ever, a, sizeof a); snprintf(s, sizeof s, "/ %s", a); gfx_text(&mono10, s, 222 + w, 104, MUT, GFX_L);
    gfx_rect(0, 116, 320, 54, PANEL);
    char c0[24], c1[24], c2[24]; dur(d->up, c0, sizeof c0); fmt_diff(d->pool_diff, c1, sizeof c1); ago(d->share_ago, a, sizeof a); snprintf(c2, sizeof c2, d->share_ago < 0 ? "%s" : "%s ago", a);
    const char *k[3] = { "UPTIME", "POOL DIFF", "LAST SHARE" }, *vv[3] = { c0, c1, c2 }; uint16_t col[3] = { TXT, TXT, d->share_ago >= 0 && d->share_ago < 300 ? GRN : MUT };
    for (int i = 0; i < 3; i++) { int cx = 12 + i * 106; if (i) gfx_vline(i * 106 + 1, 124, 38, LINE2); label(k[i], cx, 136, GFX_L); gfx_text(&mono14, vv[i], cx, 157, col[i], GFX_L); }
}
// 2: everything in a 4x3 grid
static void page_grid(const scr_t *d) {
    gfx_fill(BG2);
    gfx_text(&mono10, "3BMINER", 5, 13, ACC, GFX_L); if (d->tls) gfx_lock(64, 13, GRN);
    gfx_text(&mono10, d->connected ? d->pool : "not connected", 160, 13, d->connected ? (d->fallback ? YEL : DIM) : RED, GFX_C);
    char t[8]; hhmm(d, t, sizeof t); gfx_text(&mono10, t, 315, 13, TXT, GFX_R);
    char v[12][24], sub[12] = { 0 }, a[16]; uint16_t col[12];
    const char *k[12] = { "HASHRATE", "ACCEPTED", "REJ", "LAST SHR", "BEST", "BEST EVER", "POOL DIFF", "NET DIFF", "BLOCK", "TEMP", "WIFI", "UPTIME" };
    const char *u = rate(d->hps, a, sizeof a); snprintf(v[0], 24, "%s%c", a, u[0]); col[0] = ACC;
    commas(v[1], 24, d->acc); col[1] = TXT;
    snprintf(v[2], 24, "%u", (unsigned)d->rej); double rp = d->acc + d->rej ? 100.0 * d->rej / (d->acc + d->rej) : 0; col[2] = rp > 2 ? RED : d->rej ? YEL : TXT;
    char rps[12]; snprintf(rps, sizeof rps, "%.2f%%", rp);
    ago(d->share_ago, v[3], 24); col[3] = d->share_ago >= 0 && d->share_ago < 300 ? GRN : MUT;
    fmt_diff(d->best, v[4], 24); col[4] = YEL; fmt_diff(d->best_ever, v[5], 24); col[5] = YEL;
    fmt_diff(d->pool_diff, v[6], 24); col[6] = TXT; if (d->net_diff > 0) fmt_diff(d->net_diff, v[7], 24); else strcpy(v[7], "-"); col[7] = TXT;
    if (d->height > 0) commas(v[8], 24, d->height); else strcpy(v[8], "-"); col[8] = TXT;
    if (!isnan(d->temp)) snprintf(v[9], 24, "%.0f\xb0" "C", d->temp); else strcpy(v[9], "-"); col[9] = isnan(d->temp) ? MUT : d->temp > 70 ? RED : d->temp > 55 ? YEL : GRN;
    if (d->wifi) snprintf(v[10], 24, "%ddBm", d->rssi); else strcpy(v[10], "off"); col[10] = !d->wifi || d->rssi < -78 ? RED : d->rssi < -68 ? YEL : TXT;
    dur(d->up, v[11], 24); col[11] = TXT;
    for (int i = 0; i < 12; i++) {
        int X = 4 + (i % 4) * 79, Y = 19 + (i / 4) * 50;
        gfx_rrect(X, Y, 76, 47, 3, PANEL); label(k[i], X + 5, Y + 14, GFX_L);
        if (i == 2 && d->rej) gfx_text(&mono10, rps, X + 72, Y + 14, col[2], GFX_R);
        gfx_text(&mono14, v[i], X + 5, Y + 37, col[i], GFX_L);
    }
    (void)sub;
}
// bitcoin's supply at a height (the subsidy halves every 210,000 blocks)
static double supply(int h) { double s = 0, sub = 50; for (int b = 0; b <= h && sub > 1e-8; b += 210000, sub /= 2) { int n = h - b + 1; s += sub * (n < 210000 ? n : 210000); } return s; }
static int tip(const scr_t *d) { return d->mp.blocks_n ? d->mp.height[0] : d->height > 0 ? d->height - 1 : 0; }   // the stratum job builds the next block
// 5: block clock
static void page_blocks(const scr_t *d) {
    gfx_fill(BG);
    const int bw = 64, bh = 50, by = 8, xs[4] = { 8, 86, 162, 238 }; char s[40], a[24];
    // the next block (pending): ETA from the period's average block time
    gfx_frame(xs[0], by, bw, bh, PUR); gfx_rect(xs[0] + 1, by + 1, bw - 2, 10, PURDK);
    gfx_text(&mono10, "NEXT", xs[0] + bw / 2, by + 24, PUR, GFX_C);
    if (d->mp.blocks_n && d->mp.block_avg_s && d->now > 1700000000) { int eta = (int)(d->mp.block_avg_s - (d->now - d->mp.time[0])) / 60; if (eta >= 1) snprintf(s, sizeof s, "~%d min", eta); else snprintf(s, sizeof s, "soon"); }
    else snprintf(s, sizeof s, "-");
    gfx_text(&mono10, s, xs[0] + bw / 2, by + 36, TXT, GFX_C);
    if (d->mp.fees_ok) { snprintf(s, sizeof s, "%d sat/vB", d->mp.fee_fast); gfx_text(&mono10, s, xs[0] + bw / 2, by + 47, MUT, GFX_C); }
    gfx_vdash(79, 6, 54, MUT2, 2, 3);
    for (int i = 0; i < 3; i++) {
        int X = xs[i + 1]; gfx_rect(X, by, bw, bh, i ? PANEL : ACCDK); gfx_rect(X, by, bw, 10, i ? LINE2 : ACC);
        if (i < d->mp.blocks_n) {
            commas(s, sizeof s, d->mp.height[i]); gfx_text(&mono10, s, X + bw / 2, by + 26, TXT, GFX_C);
            if (d->now > 1700000000) { ago((int)(d->now - d->mp.time[i]), a, sizeof a); snprintf(s, sizeof s, "%s ago", a); gfx_text(&mono10, s, X + bw / 2, by + 41, i ? MUT : ACC2, GFX_C); }
        } else gfx_text(&mono10, "-", X + bw / 2, by + 30, MUT, GFX_C);
    }
    // the clock
    struct tm t; localtime_r(&d->now, &t); bool clk = d->now > 1700000000;
    snprintf(s, sizeof s, clk ? "%02d" : "--", t.tm_hour); gfx_text(&mono48, s, 8, 118, TXT, GFX_L);
    gfx_text(&mono48, ":", 64, 114, ACC, GFX_L);
    snprintf(s, sizeof s, clk ? "%02d" : "--", t.tm_min); gfx_text(&mono48, s, 86, 118, TXT, GFX_L);
    if (clk) { strftime(s, sizeof s, "%a %d %b", &t); for (char *p = s; *p; p++) if (*p >= 'a' && *p <= 'z') *p -= 32; label(s, 10, 136, GFX_L); }
    rate_s(d->hps, s, sizeof s); gfx_text(&mono12, s, 10, 160, ACC, GFX_L);
    commas(a, sizeof a, d->acc); snprintf(s, sizeof s, "%s sh", a); gfx_text(&mono12, s, 92, 160, DIM, GFX_L);
    // the halving
    int h = tip(d), hx = 180; label("NEXT HALVING", hx, 80, GFX_L);
    if (h > 0) {
        int left = (h / 210000 + 1) * 210000 - h; commas(a, sizeof a, left); snprintf(s, sizeof s, "%s blk", a); gfx_text(&mono14, s, hx, 100, TXT, GFX_L);
        double sec = d->mp.block_avg_s ? d->mp.block_avg_s : 600; snprintf(s, sizeof s, "~%.0f days", left * sec / 86400); gfx_text(&mono10, s, hx, 115, MUT, GFX_L);
        float ep = (h % 210000) / 210000.0f; gfx_bar(hx, 124, 132, 6, ep, ACC, FIELD);
        snprintf(s, sizeof s, "EPOCH %.0f%%", ep * 100); gfx_text(&mono10, s, hx, 144, ACC2, GFX_L);
        commas(a, sizeof a, h); snprintf(s, sizeof s, "#%s", a); gfx_text(&mono10, s, 312, 160, DIM, GFX_R);
    }
    if (d->mp.fees_ok) { snprintf(s, sizeof s, "fees %d/%d", d->mp.fee_fast, d->mp.fee_hour); gfx_text(&mono10, s, 312, 144, MUT, GFX_R); }
}
// 6: the price
static void page_price(const scr_t *d) {
    gfx_fill(BG2); char s[40], a[24];
    gfx_text(&mono12, "BTC", 8, 18, ACC, GFX_L); gfx_text(&mono12, "/ USD", 36, 18, MUT, GFX_L);
    hhmm(d, s, sizeof s); gfx_text(&mono12, s, 312, 18, TXT, GFX_R);
    if (!d->mp.price_ok) { gfx_text(&mono14, "waiting for the price", 160, 80, MUT, GFX_C); gfx_text(&mono10, "mempool.bumblebeam.org", 160, 98, MUT2, GFX_C); }
    else {
        commas(a, sizeof a, llround(d->mp.usd)); snprintf(s, sizeof s, "$%s", a); gfx_text(&mono32, s, 8, 58, TXT, GFX_L);
        if (d->mp.usd_24h > 0) {
            double ch = (d->mp.usd / d->mp.usd_24h - 1) * 100; bool up = ch >= 0; uint16_t c = up ? GRN : RED;
            snprintf(s, sizeof s, "%+.2f%%", ch); int w = gfx_text(&mono14, s, 312, 50, c, GFX_R);
            int tx = 312 - w - 16; if (up) gfx_tri(tx, 50, tx + 6, 40, tx + 12, 50, c); else gfx_tri(tx, 40, tx + 6, 50, tx + 12, 40, c);
            label("24H", 312, 64, GFX_R);
        }
        gfx_dash(8, 100, 304, LINE, 2, 3);
        if (d->mp.chart_n >= 2) {
            float lo = d->mp.chart[0], hi = lo; for (int i = 1; i < d->mp.chart_n; i++) { if (d->mp.chart[i] < lo) lo = d->mp.chart[i]; if (d->mp.chart[i] > hi) hi = d->mp.chart[i]; }
            float pad = (hi - lo) * .08f + 1; float y = gfx_spark(8, 72, 304, 56, d->mp.chart, d->mp.chart_n, lo - pad, hi + pad, YEL, AREA_ACC, true);
            gfx_dot(311, y, 3, YEL);
        }
    }
    gfx_rect(0, 132, 320, 38, PANEL);
    char v0[24] = "-", v1[24] = "-", v2[24];
    if (d->mp.price_ok) { commas(v0, sizeof v0, llround(1e8 / d->mp.usd)); int h = tip(d); if (h > 0) { double m = supply(h) * d->mp.usd; snprintf(v1, sizeof v1, m >= 1e12 ? "$%.2fT" : "$%.0fB", m >= 1e12 ? m / 1e12 : m / 1e9); } }
    rate_s(d->hps, v2, sizeof v2);
    const char *k[3] = { "SATS/$", "MCAP", "MINER" }, *vv[3] = { v0, v1, v2 }; uint16_t col[3] = { TXT, TXT, ACC };
    for (int i = 0; i < 3; i++) { int X = 8 + i * 104; if (i) gfx_vline(i * 104 + 1, 138, 26, LINE2); label(k[i], X, 146, GFX_L); gfx_text(&mono12, vv[i], X, 162, col[i], GFX_L); }
}
void scr_draw(int page, const scr_t *d) {
    switch (page) { case 1: page_grid(d); break; case 2: page_blocks(d); break; case 3: page_price(d); break; default: page_big(d); }
}
