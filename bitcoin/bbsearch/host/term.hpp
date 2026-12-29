// The program's words. On a terminal: lines that scroll, and under them the live lines, redrawn in place. Elsewhere (a
// file, a pipe, a service, HiveOS) only the lines.
#pragma once
#include <string>
#include <vector>

void term_start();                      // the live lines, where stdout is a terminal that can redraw them
bool term_live();                       // they are on: the signal handlers then leave their words to run_pool's thread
void term_set(const std::vector<std::string> &lines);   // the live lines from now on (cut to the window's width)
void term_line(const std::string &s);   // a line above them, without the time; wrapped between words on a terminal
void term_end();                        // the live lines erased, and off for good
void term_restore();                    // the console's output mode set back (Windows); no lock: for every end of the process
