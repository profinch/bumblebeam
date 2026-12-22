#pragma once
// The head link: a board without Wi-Fi (or told to) reaches its puzzle pool through a head, a board or a computer that
// has it on USB and is on the network (the ESP32-P4 Mini with its USB hub; tools/head.py on a computer). It runs on the
// board's console port, the one its log goes out on (USB Serial/JTAG, or UART0 behind a USB-UART bridge), as lines that
// start with "@3B " among the log:
//   head -> board  @3B H <unix time> <head name>            hello, every 10 s: the link is up for 30 s from it
//   board -> head  @3B I {"board":..,"name":..,"ver":..,"wifi":..,"ip":..,"off":..,"hold":..}   who answers the hello
//   head -> board  @3B W <seconds>                           Wi-Fi on for that long (the radio is off behind a head with pzlink 2)
//   board -> head  @3B P <n> <path> <JSON body>              POST <path> on the puzzle pool for the board
//   head -> board  @3B R <n> <HTTP status> <body>            its answer (status 0 = none), on one line
//   head -> board  @3B U/B/E/A, board -> head @3B O           a firmware image through the head (docs/head.md)
//   head -> board  @3B L                                     send the log ring: "@3B L <line>" each, then "@3B LE <lines>"
//   head -> board  @3B X                                     leave the USB bus for 0.5 s and come back (asked only)
// The board's search, leases, pings, reports and seals stay its own: the head only carries the requests (paths
// /api/pool/... only), so a find goes over USB sealed to the pool, as it goes over Wi-Fi
#include <stdbool.h>
#include <stddef.h>
void link_start(void);
bool link_up(void);                 // a head said hello within 30 s
bool link_use(void);                // the puzzle's requests go through the head now: it is up, and no Wi-Fi or settings say USB
// POST through the head; the answer's body in *body (malloc'd, NUL-ended, at most cap; the caller frees). The HTTP status, 0 = no answer
int link_post(const char *path, const char *json, char **body, int cap);
size_t link_json(char *b, size_t n);   // the "link" block of /api/puzzle: up, head, requests, failures
