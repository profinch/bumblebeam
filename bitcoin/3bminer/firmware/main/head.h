#pragma once
// Head mode (ESP32-P4, Kconfig PZ_HEAD): the boards on the USB hub reach the puzzle pool through this board. Its USB host
// (Full Speed: the boards are USB 1.1 and ESP-IDF has no transaction translator for them behind the hub's High Speed)
// opens each board as a serial port, says hello every 10 s, and carries the boards' "@3B P" requests to the pool as
// HTTPS POSTs, their answers back as "@3B R" lines (link.h has the protocol and the boards' side)
#include <stddef.h>
#if __has_include("sdkconfig.h")
#include "sdkconfig.h"
#endif
#if CONFIG_PZ_HEAD
void head_start(void);
size_t head_json(char *b, size_t n);   // /api/head: the hub's ports and the boards on them
void head_hub_cycle(void);              // POST /api/head/cycle: the hub's power off for 1 s and on (a hub that lost power)
#else
static inline void head_start(void) {}
#endif
