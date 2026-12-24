#pragma once
// The MIPI-CSI camera of a board behind a head (Kconfig BOARD_HAS_CSI_CAMERA: the wt0132-p4 with an SC2336 module in its
// CSI connector). Snapshots on demand only: the head asks over the link ("@3B C", link.h), the board grabs a frame
// (esp_video: CSI, ISP and its auto exposure / white balance), encodes it with the P4's JPEG engine and sends it back in
// base64 lines. Nothing runs and no frame buffer is held while nobody asks; a board with no camera logs that once at start,
// and looks again only when the head asks for the camera (at most every 10 s), never while idle
#include <stdbool.h>
#include <stddef.h>
#if __has_include("sdkconfig.h")
#include "sdkconfig.h"
#endif
#if CONFIG_BOARD_HAS_CSI_CAMERA
void camcsi_start(void);         // at start: the sensor looked for (once), nothing kept running
bool camcsi_present(void);       // a sensor known: found at start or on a request since, and no frame missed since
// "@3B C <n> [size] [quality]" from the head (link.c's reader): queued for the camera task, which answers with
// "@3B CH/CD/CE <n>" or "@3B CX <n> <why>"
void camcsi_request(const char *args);
// "@3B S <n> <div> <quality> <fps>" from the head: frames one after another as "@3B CH/CD/CE <n>" at most fps a second,
// for 5 s from the last such line (the head repeats it while its viewer watches); fps 0 stops it
void camcsi_stream(const char *args);
// "@3B K <n> [<var> <val>|save|reset|get]" from the head: the camera's settings changed, saved or read; the board
// answers "@3B KR <n> <JSON>" (its controls with ranges and values, and the stream's size, fps and quality)
void camcsi_control(const char *args);
#else
static inline void camcsi_start(void) {}
static inline bool camcsi_present(void) { return false; }
static inline void camcsi_request(const char *args) { (void)args; }
static inline void camcsi_stream(const char *args) { (void)args; }
static inline void camcsi_control(const char *args) { (void)args; }
#endif
