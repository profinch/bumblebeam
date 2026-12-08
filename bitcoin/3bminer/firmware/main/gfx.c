#include "gfx.h"
#include <string.h>
#include <math.h>
#include "esp_heap_caps.h"
uint16_t *gfx_fb;
extern const uint16_t bee20_rgb[400]; extern const uint8_t bee20_a[400];
bool gfx_init(void) { gfx_fb = heap_caps_malloc(GFX_W * GFX_H * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); return gfx_fb != NULL; }
static inline void px(int x, int y, uint16_t c) { if ((unsigned)x < GFX_W && (unsigned)y < GFX_H) gfx_fb[y * GFX_W + x] = c; }
// c over the pixel with alpha a (0..255)
static inline void blend(int x, int y, uint16_t c, int a) {
    if ((unsigned)x >= GFX_W || (unsigned)y >= GFX_H || a <= 0) return;
    uint16_t *p = &gfx_fb[y * GFX_W + x]; if (a >= 255) { *p = c; return; }
    uint32_t b = *p, r = ((c >> 11) * a + (b >> 11) * (255 - a)) / 255, g = (((c >> 5) & 63) * a + ((b >> 5) & 63) * (255 - a)) / 255, bl = ((c & 31) * a + (b & 31) * (255 - a)) / 255;
    *p = r << 11 | g << 5 | bl;
}
void gfx_fill(uint16_t c) { for (int i = 0; i < GFX_W * GFX_H; i++) gfx_fb[i] = c; }
void gfx_rect(int x, int y, int w, int h, uint16_t c) {
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    if (x + w > GFX_W) w = GFX_W - x;
    if (y + h > GFX_H) h = GFX_H - y;
    for (int j = 0; j < h; j++) { uint16_t *p = &gfx_fb[(y + j) * GFX_W + x]; for (int i = 0; i < w; i++) p[i] = c; }
}
void gfx_hline(int x, int y, int w, uint16_t c) { gfx_rect(x, y, w, 1, c); }
void gfx_vline(int x, int y, int h, uint16_t c) { gfx_rect(x, y, 1, h, c); }
void gfx_frame(int x, int y, int w, int h, uint16_t c) { gfx_hline(x, y, w, c); gfx_hline(x, y + h - 1, w, c); gfx_vline(x, y, h, c); gfx_vline(x + w - 1, y, h, c); }
void gfx_dash(int x, int y, int w, uint16_t c, int on, int off) { for (int i = 0; i < w; i += on + off) gfx_rect(x + i, y, on < w - i ? on : w - i, 1, c); }
void gfx_vdash(int x, int y, int h, uint16_t c, int on, int off) { for (int i = 0; i < h; i += on + off) gfx_rect(x, y + i, 1, on < h - i ? on : h - i, c); }
// coverage of a pixel by a disc, sampled 4x4
static int disc_cov(float px_, float py_, float cx, float cy, float r) {
    int n = 0; for (int sy = 0; sy < 4; sy++) for (int sx = 0; sx < 4; sx++) { float dx = px_ + (sx + .5f) / 4 - cx, dy = py_ + (sy + .5f) / 4 - cy; n += dx * dx + dy * dy <= r * r; }
    return n * 255 / 16;
}
void gfx_dot(float cx, float cy, float r, uint16_t c) {
    for (int y = (int)floorf(cy - r); y <= (int)ceilf(cy + r); y++) for (int x = (int)floorf(cx - r); x <= (int)ceilf(cx + r); x++) blend(x, y, c, disc_cov(x, y, cx, cy, r));
}
void gfx_rrect(int x, int y, int w, int h, int r, uint16_t c) {
    gfx_rect(x + r, y, w - 2 * r, h, c); gfx_rect(x, y + r, r, h - 2 * r, c); gfx_rect(x + w - r, y + r, r, h - 2 * r, c);
    for (int j = 0; j < r; j++) for (int i = 0; i < r; i++) {   // the four corners, anti-aliased
        int a = disc_cov(i, j, r, r, r);
        blend(x + i, y + j, c, a); blend(x + w - 1 - i, y + j, c, a); blend(x + i, y + h - 1 - j, c, a); blend(x + w - 1 - i, y + h - 1 - j, c, a);
    }
}
void gfx_tri(int x0, int y0, int x1, int y1, int x2, int y2, uint16_t c) {   // filled, by pixel centres
    int minx = x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2), maxx = x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2);
    int miny = y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2), maxy = y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2);
    for (int y = miny; y <= maxy; y++) for (int x = minx; x <= maxx; x++) {
        float px_ = x + .5f, py_ = y + .5f;
        float d0 = (x1 - x0) * (py_ - y0) - (y1 - y0) * (px_ - x0), d1 = (x2 - x1) * (py_ - y1) - (y2 - y1) * (px_ - x1), d2 = (x0 - x2) * (py_ - y2) - (y0 - y2) * (px_ - x2);
        if ((d0 >= 0 && d1 >= 0 && d2 >= 0) || (d0 <= 0 && d1 <= 0 && d2 <= 0)) px(x, y, c);
    }
}
static const glyph_t *glyph(const font_t *f, char ch) { const char *p = strchr(f->chars, ch); return p && ch ? &f->g[p - f->chars] : NULL; }
int gfx_textw(const font_t *f, const char *s) { int w = 0; for (; *s; s++) { const glyph_t *g = glyph(f, *s); w += g ? g->adv : f->adv; } return w; }
int gfx_text(const font_t *f, const char *s, int x, int y, uint16_t c, int align) {
    int w = gfx_textw(f, s); if (align == GFX_C) x -= w / 2; else if (align == GFX_R) x -= w;
    for (; *s; s++) {
        const glyph_t *g = glyph(f, *s); if (!g) { x += f->adv; continue; }
        const uint8_t *b = f->bmp + g->off; int rb = (g->w + 1) / 2;
        for (int j = 0; j < g->h; j++) for (int i = 0; i < g->w; i++) { int v = b[j * rb + i / 2]; v = i & 1 ? v & 15 : v >> 4; if (v) blend(x + g->x + i, y + g->y + j, c, v * 17); }
        x += g->adv;
    }
    return w;
}
void gfx_bar(int x, int y, int w, int h, float frac, uint16_t c, uint16_t back) {
    frac = frac < 0 ? 0 : frac > 1 ? 1 : frac; gfx_rect(x, y, w, h, back); gfx_rect(x, y, (int)lroundf(w * frac), h, c);
}
// a chart drawn column by column (x only grows): the line is a 1.6 px band around the interpolated y, joined between columns
float gfx_spark(int x, int y, int w, int h, const float *v, int n, float lo, float hi, uint16_t c, uint16_t area, bool area_on) {
    if (n < 2) return y + h - 1;
    if (lo == hi) { lo = hi = v[0]; for (int i = 1; i < n; i++) { if (v[i] < lo) lo = v[i]; if (v[i] > hi) hi = v[i]; } }
    float span = hi - lo > 0 ? hi - lo : 1, prev = 0;
    for (int X = 0; X < w; X++) {
        float t = (float)X * (n - 1) / (w - 1); int i = (int)t; if (i >= n - 1) i = n - 2; float f = t - i;
        float val = v[i] + (v[i + 1] - v[i]) * f, Y = y + h - 1 - (val - lo) / span * (h - 1);
        if (area_on) for (int yy = (int)ceilf(Y); yy < y + h; yy++) px(x + X, yy, area);
        float a = X ? fminf(prev, Y) : Y, b = X ? fmaxf(prev, Y) : Y; a -= .8f; b += .8f;
        for (int yy = (int)floorf(a); yy <= (int)ceilf(b); yy++) { float cov = fminf(yy + 1, b) - fmaxf(yy, a); if (cov > 0) blend(x + X, yy, c, (int)(fminf(cov, 1) * 255)); }
        prev = Y;
    }
    return prev;
}
float gfx_spark_fade(int x, int y, int w, int h, const float *v, int n, float lo, float hi, uint16_t c, int a) {
    if (n < 2) return y + h - 1;
    float span = hi - lo > 0 ? hi - lo : 1, prev = 0, edge = w * .12f;
    for (int X = 0; X < w; X++) {
        float t = (float)X * (n - 1) / (w - 1); int i = (int)t; if (i >= n - 1) i = n - 2; float f = t - i;
        float val = v[i] + (v[i + 1] - v[i]) * f, Y = y + h - 1 - (val - lo) / span * (h - 1);
        float e = fminf(1, fminf((X + .5f) / edge, (w - X - .5f) / edge));   // the side fade
        for (int yy = (int)ceilf(Y); yy < y + h; yy++) blend(x + X, yy, c, (int)(a * e * (1 - (yy - y + .5f) / h)));   // the area's
        float lo_ = X ? fminf(prev, Y) : Y, hi_ = X ? fmaxf(prev, Y) : Y; lo_ -= .8f; hi_ += .8f;
        for (int yy = (int)floorf(lo_); yy <= (int)ceilf(hi_); yy++) { float cov = fminf(yy + 1, hi_) - fmaxf(yy, lo_); if (cov > 0) blend(x + X, yy, c, (int)(fminf(cov, 1) * 255 * e)); }
        prev = Y;
    }
    return prev;
}
void gfx_bee(int x, int y) { for (int j = 0; j < 20; j++) for (int i = 0; i < 20; i++) blend(x + i, y + j, bee20_rgb[j * 20 + i], bee20_a[j * 20 + i] * 17); }
void gfx_wifi(int x, int y, int rssi, uint16_t on, uint16_t off) {
    int lit = rssi > -50 ? 4 : rssi > -60 ? 3 : rssi > -70 ? 2 : rssi > -90 ? 1 : 0;
    for (int i = 0; i < 4; i++) gfx_rect(x + i * 3, y - 3 - i * 2, 2, 3 + i * 2, i < lit ? on : off);
}
void gfx_lock(int x, int y, uint16_t c) {
    gfx_rect(x, y - 5, 7, 5, c);
    for (int j = -4; j <= 0; j++) for (int i = 0; i < 7; i++) { float dx = i + .5f - 3.5f, dy = j + .5f; float d = sqrtf(dx * dx + dy * dy); if (dy <= .5f && d > 1.8f && d < 3.0f) px(x + i, y - 5 + j, c); }
}
void gfx_arc(float cx, float cy, float r, float w, float a0, float a1, uint16_t c) {
    // one sample a pixel, the edges anti-aliased by distance: across the band from the radius, at the ends from the round caps'
    // centres (the band's own angular cut stays inside a cap); atan2 only for pixels the band can cover
    if (a1 <= a0) return;
    const float d2r = (float)M_PI / 180, h = w / 2, e0x = cx + r * cosf(a0 * d2r), e0y = cy + r * sinf(a0 * d2r), e1x = cx + r * cosf(a1 * d2r), e1y = cy + r * sinf(a1 * d2r);
    for (int y = (int)floorf(cy - r - h - 1); y <= (int)ceilf(cy + r + h + 1); y++) for (int x = (int)floorf(cx - r - h - 1); x <= (int)ceilf(cx + r + h + 1); x++) {
        float px_ = x + .5f, py_ = y + .5f, dx = px_ - cx, dy = py_ - cy, band = h + .5f - fabsf(sqrtf(dx * dx + dy * dy) - r);
        if (band <= 0) continue;
        float cov = 0;
        float a = atan2f(dy, dx) / d2r; while (a < a0) a += 360;
        if (a <= a1) cov = band > 1 ? 1 : band;
        if (cov < 1) {
            float ex = px_ - e0x, ey = py_ - e0y, k = h + .5f - sqrtf(ex * ex + ey * ey); if (k > cov) cov = k > 1 ? 1 : k;
            ex = px_ - e1x; ey = py_ - e1y; k = h + .5f - sqrtf(ex * ex + ey * ey); if (k > cov) cov = k > 1 ? 1 : k;
        }
        blend(x, y, c, (int)(cov * 255));
    }
}
