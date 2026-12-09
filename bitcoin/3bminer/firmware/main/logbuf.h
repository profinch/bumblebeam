#pragma once
#include <stddef.h>
#define LOGBUF_CAP 6144   // the ring: ~60 lines, internal RAM
// the board's recent log lines (everything ESP_LOG prints) kept in RAM, for /api/logs: what a USB serial
// console would show, without the cable
void logbuf_start(void);
size_t logbuf_read(char *dst, size_t cap);   // the kept text, oldest first; its length
