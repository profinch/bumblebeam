#pragma once
// Head mode (ESP32-P4, Kconfig PZ_HEAD): the boards on the USB hub reach the puzzle pool through this board. Its USB host
// (Full Speed: the boards are USB 1.1 and ESP-IDF has no transaction translator for them behind the hub's High Speed)
// opens each board as a serial port, says hello every 10 s, and carries the boards' "@3B P" requests to the pool as
// HTTPS POSTs, their answers back as "@3B R" lines (link.h has the protocol and the boards' side)
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#if __has_include("sdkconfig.h")
#include "sdkconfig.h"
#endif
#if CONFIG_PZ_HEAD
void head_start(void);
size_t head_json(char *b, size_t n);   // /api/head: the hub's ports and the boards on them
bool head_board_wifi(int hub_port, int seconds);   // POST /api/head/wifi?port=N: that board's Wi-Fi on for a while ("@3B W"), false if no board is open there
int head_board_log(int hub_port, char *buf, size_t cap, char *msg, size_t msgn);   // GET /api/head/log?port=N: the board's log ring ("@3B L"); bytes, or -1 with msg
// GET :81/api/head/stream?port=N: a stream from the board's camera ("@3B S"), one viewer a port: begin gives the port's
// slot (-1 and msg: no board, busy), frame the next whole frame (0 none yet, -1 ended), end stops it
int head_stream_begin(int hub_port, int div, int q, int fps, char *msg, size_t msgn);
int head_stream_frame(int slot, uint32_t *seq, uint8_t *buf, size_t cap, int *w, int *h, int wait_ms, char *msg, size_t msgn);
void head_stream_end(int slot);
unsigned head_stream_bad(int slot);
bool head_board_control(int hub_port, const char *cmd, char *out, size_t cap, char *msg, size_t msgn);   // GET /api/head/camera/control: the camera's settings ("@3B K")   // frames that came in damaged and were dropped
int head_board_camera(int hub_port, int div, int q, uint8_t *buf, size_t cap, int *w, int *h, char *msg, size_t msgn);   // GET /api/head/camera?port=N: a JPEG from the board's camera ("@3B C"); bytes, or -1 with msg
bool head_board_update(int hub_port, const uint8_t *img, int len, char *msg, size_t msgn);   // POST /api/head/update?port=N: push a firmware image to the board ("@3B U/B/E"); msg gets the outcome
bool head_board_reset(int hub_port, char *msg, size_t msgn);   // POST /api/head/reset?port=N: the board reset into its app (DTR/RTS as esptool does)
void head_hub_cycle(void);              // POST /api/head/cycle: the hub's power off for 1 s and on (a hub that lost power)
#else
static inline void head_start(void) {}
#endif
