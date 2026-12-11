#pragma once
#include <stdbool.h>
#include "esp_http_server.h"
void web_start(void);
bool web_post_allowed(httpd_req_t *r);
bool web_get_allowed(httpd_req_t *r);    // false = refused (403 sent): a state-changing GET from a site outside the LAN
void web_cors(httpd_req_t *r);
esp_err_t web_register(httpd_handle_t s, const httpd_uri_t *u);   // httpd_register_uri_handler behind the Host check (DNS rebinding)
const char *main_restart_why(void);     // "" or why the firmware last restarted itself (main.c)           // CORS for a LAN page only   // false = refused (403 sent): a cross-site POST from outside the LAN
esp_err_t web_json(httpd_req_t *r, const char *body);   // a JSON answer with the LAN-only CORS header
extern volatile bool web_restart_asked;               // web_restart_soon could not start its task: main.c restarts
void web_restart_soon(void);                            // restart in 0.6 s, after the answer has gone out
void fmt_diff(double d, char *out, int n);   // a difficulty the way the page shows it: 1.59K, 145.09T, 0.001953
