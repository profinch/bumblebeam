#pragma once
#include <stdbool.h>
#include <stdint.h>
// background search for other miners on the board's subnet (see swarm.c); the list is what /alive answers
extern volatile bool g_ota_busy;            // set by the firmware upload: the search and the hashers wait
extern volatile int g_web_long;             // web handlers that hold the server for seconds (engine check, card format): the health check waits
void swarm_start(void);
bool swarm_add(uint32_t ip);
bool swarm_forget(uint32_t ip);
bool swarm_scan(uint32_t net);              // a pass over net's /24 now (the page's Scan network), its miners added             // dropped from the list (the Swarm page's Forget); a scan may find it again                // a miner added by hand (network byte order), kept with the found ones
int swarm_alive_json(char *b, int cap, const char *self);
