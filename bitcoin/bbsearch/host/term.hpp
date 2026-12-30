// The program's words. On a terminal: lines that scroll, and under them the live lines, redrawn in place. Elsewhere (a
// file, a pipe, a service, HiveOS) only the lines.
//
// Colours: TERM_DIM, TERM_OK, TERM_BAD and TERM_END in a line; they take no width and are left out where there are none (a
// log, NO_COLOR set).
#pragma once
#define TERM_DIM "\001"
#define TERM_OK "\002"
#define TERM_BAD "\003"
#define TERM_END "\004"
#include <string>
#include <vector>

void term_start();                      // the live lines, where stdout is a terminal that can redraw them
bool term_live();                       // they are on: the signal handlers then leave their words to run_pool's thread
void term_set(const std::vector<std::string> &lines);   // the live lines from now on (cut to the window's width)
bool term_draw(const std::vector<std::string> &lines, const std::string &line);  // the same on a thread of its own (line: one above them, or empty), never waits; false: the last ones are not out yet (a stopped terminal)
bool term_front();                      // live and in the terminal's foreground (in the background only plain lines are written)
void term_line(const std::string &s);   // a line above them, without the time; wrapped between words on a terminal
int term_width();                       // the window's columns (80 where unknown)
size_t term_len(const std::string &s);   // the columns a line takes
void term_end();                        // the live lines erased, and off for good
void term_restore();                    // the console's output mode set back (Windows), the cursor shown; no lock: for every end of the process
