#pragma once
// A small renderer for the screen boards: one RGB565 frame (gfx_fb, GFX_W x GFX_H, native byte order) drawn with flat
// shapes and anti-aliased bitmap text (fonts.c), pushed to the panel by display.c. Text y is the baseline.
#include <stdint.h>
#include <stdbool.h>
#include "fonts.h"
#define GFX_W 320
#define GFX_H 170
#define RGB(hex) ((uint16_t)((((hex) >> 8) & 0xF800) | (((hex) >> 5) & 0x07E0) | (((hex) >> 3) & 0x001F)))
extern uint16_t *gfx_fb;
enum { GFX_L, GFX_C, GFX_R };   // text alignment at x
bool gfx_init(void);
void gfx_fill(uint16_t c);
void gfx_rect(int x, int y, int w, int h, uint16_t c);
void gfx_frame(int x, int y, int w, int h, uint16_t c);
void gfx_rrect(int x, int y, int w, int h, int r, uint16_t c);
void gfx_hline(int x, int y, int w, uint16_t c);
void gfx_vline(int x, int y, int h, uint16_t c);
void gfx_dash(int x, int y, int w, uint16_t c, int on, int off);
void gfx_vdash(int x, int y, int h, uint16_t c, int on, int off);
void gfx_dot(float cx, float cy, float r, uint16_t c);
void gfx_tri(int x0, int y0, int x1, int y1, int x2, int y2, uint16_t c);
int gfx_text(const font_t *f, const char *s, int x, int y, uint16_t c, int align);   // returns the width
int gfx_textw(const font_t *f, const char *s);
void gfx_bar(int x, int y, int w, int h, float frac, uint16_t c, uint16_t back);
// a line chart of n values in the box, lo..hi bottom to top (lo == hi: from the data), filled below with area (if area_on);
// returns the last point's y
float gfx_spark(int x, int y, int w, int h, const float *v, int n, float lo, float hi, uint16_t c, uint16_t area, bool area_on);
// the page's chart look: the line and an area under it that fades from a (0..255) at the top to nothing at the bottom,
// both fading out over the outer 12% at either side; returns the last point's y
float gfx_spark_fade(int x, int y, int w, int h, const float *v, int n, float lo, float hi, uint16_t c, int a);
void gfx_bee(int x, int y);                       // 20x20
void gfx_wifi(int x, int y, int rssi, uint16_t on, uint16_t off);   // 4 bars, bottom-left at x,y
void gfx_lock(int x, int y, uint16_t c);          // 7x9, bottom-left at x,y
// an arc of radius r (the stroke's centre) and width w from a0 to a1 degrees, clockwise from 3 o'clock, round ends
void gfx_arc(float cx, float cy, float r, float w, float a0, float a1, uint16_t c);
