#pragma once
#include <stddef.h>
#include "sdkconfig.h"
// the board's recent log lines (everything ESP_LOG prints) kept in RAM that a restart does not clear (a power cut does):
// for /api/logs and, over the head link, "@3B L" (link.c): what a USB serial console would show, without the cable,
// the lines from before a restart (a watchdog, a crash, an update) included
#if CONFIG_SPIRAM_ALLOW_NOINIT_SEG_EXTERNAL_MEMORY
#define LOGBUF_CAP 32768   // in PSRAM: ~350 lines
#else
#define LOGBUF_CAP 6144    // internal RAM: ~60 lines
#endif
void logbuf_start(void);
size_t logbuf_read(char *dst, size_t cap);   // the kept text, oldest first; its length
