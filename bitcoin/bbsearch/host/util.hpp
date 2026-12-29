#pragma once
#include <stdint.h>
#include <stddef.h>
#include <string>
#include <vector>

void os_random(void *buf, size_t n);          // the OS CSPRNG; aborts if it fails
double now_s();                               // monotonic seconds
int64_t unix_now();
void sleep_ms(int ms);
std::string fmt_rate(double keys_per_s);      // "3.21 G keys/s"
std::string fmt_speed(double keys_per_s);     // "3.21 G/s": the live lines and the window's title
std::string fmt_count(double n);              // "137 G" (keys)
std::string fmt_dur(double s);
std::string fmt_clock(double s);               // "1:33", "2:05:09", "3d 2:05:09"
// writes a new file readable by the owner only (0600; on Windows a DACL of the owner and SYSTEM alone), flushed to
// the disk; never replaces a file; false with the reason
bool write_private(const std::string &path, const std::string &text, std::string &why);
std::string timestamp_utc();
std::string trim(const std::string &s);       // without leading and trailing blanks
// unix time of an HTTP Date ("Wed, 09 Dec 2026 10:11:12 GMT"); 0 if it does not parse
int64_t parse_http_date(const std::string &s);
int64_t unix_from_utc(int y, int mon, int d, int h, int mi, int s);
// the directory made if missing, and a test file written into it and removed: false with the reason
bool dir_ready(const std::string &dir, std::string &why);
std::vector<std::string> list_dir(const std::string &dir);     // file names
bool file_exists(const std::string &path);
bool read_file(const std::string &path, std::string &out);
// replaces `path` (a state file: not private)
bool write_replace(const std::string &path, const std::string &text);
std::string exe_dir();                        // the directory of the running program ("." if unknown)
void set_title(const std::string &t);         // the console window's title (Windows; nothing elsewhere)
