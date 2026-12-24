// The MIPI-CSI camera of a board behind a head (camcsi.h): snapshots asked for over the link, as JPEG
#include "camcsi.h"
#include "config.h"
#include "link.h"
#include "swarm.h"   // g_ota_busy
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "esp_rom_crc.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "esp_video_init.h"
#include "esp_video_device.h"
#include "esp_video_ioctl.h"
#include "esp_cam_sensor.h"
#include "linux/videodev2.h"
#include "driver/jpeg_encode.h"
#include "driver/ppa.h"
#include "driver/gpio.h"
#include "esp_rom_sys.h"
#include "nvs.h"
#include <ctype.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
static const char *TAG = "camera";

// The camera connector's SCCB (I2C) lines on the Wireless-Tag carrier: GPIO7 SDA, GPIO8 SCL (the pins of Espressif's P4
// boards too); the module has its own 24 MHz clock. GPIO0 is the sensor's reset (low holds it): after a chip reset (power,
// the head's reset over USB) the pad comes up low and the sensor never answers, while a software restart keeps it as it
// was (found on the board: a sensor silent after a USB reset answered as soon as GPIO0 was pulled up). esp_video pulses
// it low and leaves it high before it looks for the sensor
#define CAM_SDA 7
#define CAM_SCL 8
#define CAM_RST 0
#define CAM_SCCB_HZ 100000
#define NBUF 2
#define SETTLE_US (800 * 1000)     // after the stream starts: auto exposure and white balance settle before the first frame is taken
#define IDLE_US (5 * 1000000LL)    // the stream (and its buffers) closed this long after the last snapshot
#define CHUNK 3072                 // image bytes a "@3B CD" line (4096 base64 characters)
#define LOOK_US (10 * 1000000LL)   // a camera looked for on demand at most this often (a page asking again and again)

// what the camera task is asked: a wake only, a snapshot, a stream or the settings (the last three carry the head's
// request number, to say "nocam" when no camera is found even after a look)
enum { OP_WAKE, OP_SNAP, OP_STREAM, OP_CTL };
typedef struct { int n, div, q, op; } creq_t;
static bool s_present;
static QueueHandle_t s_q;
// the open stream: its device, mapped frame buffers, the JPEG engine and the scaled copy; all let go after IDLE_US
static int s_fd = -1; static uint8_t *s_buf[NBUF]; static uint32_t s_buflen[NBUF];
static uint32_t s_w, s_h; static int64_t s_started, s_last;
static jpeg_encoder_handle_t s_jpeg; static uint8_t *s_out; static size_t s_outcap;
static ppa_client_handle_t s_ppa; static uint8_t *s_small; static size_t s_smallcap;

bool camcsi_present(void) { return s_present; }
static void ctl_started(void);   // the camera settings into the devices (below)
static bool cam_probe(bool quiet);   // the sensor looked for (below)
static void cam_lost(const char *why);   // a frame that did not come: the sensor still there? (below)

static void cam_close(void) {
    if (s_fd >= 0) {
        int type = V4L2_BUF_TYPE_VIDEO_CAPTURE; ioctl(s_fd, VIDIOC_STREAMOFF, &type);
        for (int i = 0; i < NBUF; i++) if (s_buf[i]) { munmap(s_buf[i], s_buflen[i]); s_buf[i] = NULL; }
        close(s_fd); s_fd = -1;   // the driver frees its frame buffers with the last close
    }
    if (s_jpeg) { jpeg_del_encoder_engine(s_jpeg); s_jpeg = NULL; }
    if (s_ppa) { ppa_unregister_client(s_ppa); s_ppa = NULL; }
    free(s_out); s_out = NULL; s_outcap = 0; free(s_small); s_small = NULL; s_smallcap = 0;
}
static const char *cam_open(void) {
    if (s_fd >= 0) return NULL;
    s_fd = open(ESP_VIDEO_MIPI_CSI_DEVICE_NAME, O_RDONLY);
    if (s_fd >= 0) { struct timeval to = { .tv_sec = 1 }; ioctl(s_fd, VIDIOC_S_DQBUF_TIMEOUT, &to); }   // a camera pulled out mid-stream: no frame, no wait for ever
    if (s_fd < 0) return "open";
    struct v4l2_format f = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE };
    if (ioctl(s_fd, VIDIOC_G_FMT, &f)) { cam_close(); return "gfmt"; }
    f.fmt.pix.pixelformat = V4L2_PIX_FMT_RGB565;   // the ISP's output: demosaiced, white-balanced, colour-corrected
    if (ioctl(s_fd, VIDIOC_S_FMT, &f)) { cam_close(); return "sfmt"; }
    s_w = f.fmt.pix.width; s_h = f.fmt.pix.height;
    struct v4l2_requestbuffers rq = { .count = NBUF, .type = V4L2_BUF_TYPE_VIDEO_CAPTURE, .memory = V4L2_MEMORY_MMAP };
    if (ioctl(s_fd, VIDIOC_REQBUFS, &rq)) { cam_close(); return "reqbufs"; }
    for (int i = 0; i < NBUF; i++) {
        struct v4l2_buffer b = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE, .memory = V4L2_MEMORY_MMAP, .index = i };
        if (ioctl(s_fd, VIDIOC_QUERYBUF, &b)) { cam_close(); return "querybuf"; }
        s_buf[i] = mmap(NULL, b.length, PROT_READ | PROT_WRITE, MAP_SHARED, s_fd, b.m.offset); s_buflen[i] = b.length;
        if (!s_buf[i] || s_buf[i] == MAP_FAILED) { s_buf[i] = NULL; cam_close(); return "mmap"; }
        if (ioctl(s_fd, VIDIOC_QBUF, &b)) { cam_close(); return "qbuf"; }
    }
    const jpeg_encode_engine_cfg_t ec = { .timeout_ms = 2000 };
    if (jpeg_new_encoder_engine(&ec, &s_jpeg) != ESP_OK) { s_jpeg = NULL; cam_close(); return "jpeg"; }
    // the JPEG's room: a quarter of the RGB565 frame (a 1920x1080 frame is ~150-400 KB at quality 80)
    const jpeg_encode_memory_alloc_cfg_t mc = { .buffer_direction = JPEG_ENC_ALLOC_OUTPUT_BUFFER };
    s_out = jpeg_alloc_encoder_mem(s_w * s_h / 2, &mc, &s_outcap);
    if (!s_out) { cam_close(); return "nomem"; }
    int type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
    if (ioctl(s_fd, VIDIOC_STREAMON, &type)) { cam_close(); return "streamon"; }
    s_started = esp_timer_get_time();
    ctl_started();   // the camera settings into the devices
    ESP_LOGI(TAG, "stream on: %lux%lu", (unsigned long)s_w, (unsigned long)s_h);
    return NULL;
}
// ---------------------------------------------------------------- the camera's settings ("@3B K", /api/head/camera/control)
// The controls are those the devices report (VIDIOC_QUERY_EXT_CTRL, NEXT_CTRL), integers and switches only: the sensor's
// on the CSI device (flips, exposure, AE target...) and the ISP's colour on the ISP device (brightness, contrast,
// saturation, hue); "auto_exposure" turns Espressif's AE/AGC off for a manual exposure. Plus the stream's own size,
// fps and quality. Kept in RAM and put into the devices each time the stream starts (and at once while it runs), saved
// in NVS ("camera"/"set", as text var=val;...) on "save", dropped on "reset"
#define NCTL 20
#if CONFIG_ESP_VIDEO_ENABLE_ISP_PIPELINE_CONTROLLER
// esp_video_isp_pipeline.h's (its header needs esp_ipa's, private to esp_video): 0 AE/AGC off, 1 on
esp_err_t esp_video_isp_pipeline_set_agc_status(int status);
#endif
typedef struct { char var[24], name[32]; uint32_t id; uint8_t dev, kind; int32_t min, max, step, def, val; } ctl_t;   // dev 0 CSI, 1 ISP, 2 AGC; kind 0 int, 1 bool
static ctl_t s_ctl[NCTL]; static int s_nctl;
static int s_def_div = 2, s_def_q = 70, s_def_fps = 5; static bool s_isp_seen;
static void ctl_var(char *d, size_t n, const char *name) {
    size_t k = 0; bool us = false;
    for (const char *c = name; *c && k + 1 < n; c++) {
        if (isalnum((unsigned char)*c)) { if (us && k) d[k++] = '_'; us = false; if (k + 1 < n) d[k++] = (char)tolower((unsigned char)*c); }
        else us = true;
    }
    d[k] = 0;
}
static void ctl_scan(int fd, uint8_t dev) {
    struct v4l2_query_ext_ctrl q = { .id = V4L2_CTRL_FLAG_NEXT_CTRL };
    for (int guard = 0; guard < 64 && s_nctl < NCTL && ioctl(fd, VIDIOC_QUERY_EXT_CTRL, &q) == 0; guard++) {
        const bool simple = (q.type == V4L2_CTRL_TYPE_INTEGER || q.type == V4L2_CTRL_TYPE_BOOLEAN) && !(q.flags & (V4L2_CTRL_FLAG_READ_ONLY | V4L2_CTRL_FLAG_DISABLED))
                            && (q.nr_of_dims == 0 || (q.nr_of_dims == 1 && q.elems <= 4));   // the ISP reports a plain value as one element of its size
        // the sensor's exposure in its own units is left out: the same register as the absolute one (in 100 us)
        if (simple && q.id != V4L2_CID_CAMERA_GROUP && q.id != V4L2_CID_CAMERA_STATS && q.id != V4L2_CID_JPEG_COMPRESSION_QUALITY && q.id != V4L2_CID_EXPOSURE) {
            ctl_t *c = &s_ctl[s_nctl++];
            snprintf(c->name, sizeof c->name, "%s", q.name); ctl_var(c->var, sizeof c->var, q.name);
            c->id = q.id; c->dev = dev; c->kind = q.type == V4L2_CTRL_TYPE_BOOLEAN || (q.minimum == 0 && q.maximum == 1);   // a 0/1 integer is a switch
            c->min = (int32_t)q.minimum; c->max = (int32_t)q.maximum; c->step = q.step ? (int32_t)q.step : 1; c->def = c->val = (int32_t)q.default_value;
        }
        q.id |= V4L2_CTRL_FLAG_NEXT_CTRL;
    }
}
static void ctl_init(void) {
    s_nctl = 0; s_isp_seen = false;
    int fd = open(ESP_VIDEO_MIPI_CSI_DEVICE_NAME, O_RDONLY); if (fd >= 0) { ctl_scan(fd, 0); close(fd); }
    fd = open(ESP_VIDEO_ISP1_DEVICE_NAME, O_RDONLY); if (fd >= 0) { ctl_scan(fd, 1); close(fd); }
#if CONFIG_ESP_VIDEO_ENABLE_ISP_PIPELINE_CONTROLLER
    if (s_nctl < NCTL) { ctl_t *c = &s_ctl[s_nctl++]; snprintf(c->name, sizeof c->name, "Auto Exposure"); snprintf(c->var, sizeof c->var, "auto_exposure"); c->dev = 2; c->kind = 1; c->min = 0; c->max = 1; c->step = 1; c->def = c->val = 1; }
#endif
}
static ctl_t *ctl_find(const char *var) { for (int i = 0; i < s_nctl; i++) if (!strcmp(s_ctl[i].var, var)) return &s_ctl[i]; return NULL; }
// one control into its device: on the open stream's fd (CSI), a short-lived fd (ISP), or the AE controller
static bool ctl_put(const ctl_t *c) {
    if (c->dev == 2) {
#if CONFIG_ESP_VIDEO_ENABLE_ISP_PIPELINE_CONTROLLER
        return esp_video_isp_pipeline_set_agc_status(c->val ? 1 : 0) == ESP_OK;
#else
        return false;
#endif
    }
    const int fd = c->dev == 0 ? s_fd : open(ESP_VIDEO_ISP1_DEVICE_NAME, O_RDONLY);
    if (fd < 0) return false;
    struct v4l2_ext_control x = { .id = c->id, .value = c->val };
    struct v4l2_ext_controls xs = { .ctrl_class = V4L2_CTRL_ID2CLASS(c->id), .count = 1, .controls = &x };
    const bool ok = ioctl(fd, VIDIOC_S_EXT_CTRLS, &xs) == 0;
    if (c->dev == 1) close(fd);
    return ok;
}
// the settings changed from their defaults into the devices (the stream just started); AE first, so a manual exposure holds
static void ctl_apply(void) {
    for (int pass = 0; pass < 2; pass++)
        for (int i = 0; i < s_nctl; i++) { const ctl_t *c = &s_ctl[i]; if ((c->dev == 2) == !pass && c->val != c->def && !ctl_put(c)) ESP_LOGW(TAG, "%s=%ld not taken", c->var, (long)c->val); }
}
static void ctl_text(char *b, size_t n) {   // the saved form: var=val;...
    size_t k = snprintf(b, n, "size=%d;fps=%d;quality=%d", s_def_div, s_def_fps, s_def_q);
    for (int i = 0; i < s_nctl && k < n; i++) if (s_ctl[i].val != s_ctl[i].def) k += snprintf(b + k, n - k, ";%s=%ld", s_ctl[i].var, (long)s_ctl[i].val);
}
static const char *ctl_set(const char *var, long v, bool now);
static void ctl_load(void) {
    nvs_handle_t h; char t[400]; size_t n = sizeof t;
    if (nvs_open("camera", NVS_READONLY, &h) != ESP_OK) return;
    if (nvs_get_str(h, "set", t, &n) == ESP_OK)
        for (char *save = NULL, *it = strtok_r(t, ";", &save); it; it = strtok_r(NULL, ";", &save)) { char *eq = strchr(it, '='); if (eq) { *eq = 0; ctl_set(it, strtol(eq + 1, NULL, 10), false); } }
    nvs_close(h);
}
static bool ctl_save(bool drop) {
    nvs_handle_t h; char t[400]; bool ok = false;
    if (nvs_open("camera", NVS_READWRITE, &h) != ESP_OK) return false;
    if (drop) ok = nvs_erase_key(h, "set") == ESP_OK || true;
    else { ctl_text(t, sizeof t); ok = nvs_set_str(h, "set", t) == ESP_OK; }
    ok = ok && nvs_commit(h) == ESP_OK; nvs_close(h);
    return ok;
}
// the stream just started: the ISP device reports its controls only now (read once, the saved values again), and the
// settings that differ from the defaults go into the devices
static void ctl_started(void) {
    if (!s_isp_seen) {
        s_isp_seen = true; bool any = false;
        for (int i = 0; i < s_nctl; i++) any |= s_ctl[i].dev == 1;
        if (!any) { const int fd = open(ESP_VIDEO_ISP1_DEVICE_NAME, O_RDONLY); if (fd >= 0) { ctl_scan(fd, 1); close(fd); ctl_load(); } }
    }
    ctl_apply();
}
// a setting by name; now: into the device at once when the stream runs. NULL, or why it was refused
static const char *ctl_set(const char *var, long v, bool now) {
    if (!strcmp(var, "size")) { if (v != 1 && v != 2 && v != 4) return "size: 1, 2 or 4"; s_def_div = (int)v; return NULL; }
    if (!strcmp(var, "fps")) { if (v < 1 || v > 30) return "fps: 1-30"; s_def_fps = (int)v; return NULL; }
    if (!strcmp(var, "quality")) { if (v < 1 || v > 100) return "quality: 1-100"; s_def_q = (int)v; return NULL; }
    ctl_t *c = ctl_find(var); if (!c) return "no such control";
    if (v < c->min || v > c->max) return "out of range";
    c->val = (int32_t)v;
    if (now && s_fd >= 0 && !ctl_put(c)) return "the device refused it";
    return NULL;
}
// the settings as JSON: the controls with their ranges, defaults and values, and the stream's
static void ctl_json(char *b, size_t n, const char *err) {
    size_t k = snprintf(b, n, "{%s%s%s\"stream\":{\"size\":%d,\"fps\":%d,\"quality\":%d},\"streaming\":%s,\"controls\":[", err ? "\"error\":\"" : "", err ? err : "", err ? "\"," : "",
                        s_def_div, s_def_fps, s_def_q, s_fd >= 0 ? "true" : "false");
    if (k >= n - 3) k = n - 3;
    for (int i = 0; i < s_nctl; i++) {   // an entry that does not fit whole is left out, room kept for the "]}"
        const ctl_t *c = &s_ctl[i];
        const size_t at = k;
        k += snprintf(b + k, n - 3 - k, "%s{\"var\":\"%s\",\"name\":\"%s\",\"type\":\"%s\",\"min\":%ld,\"max\":%ld,\"step\":%ld,\"def\":%ld,\"val\":%ld}", i ? "," : "", c->var, c->name,
                      c->kind ? "bool" : "int", (long)c->min, (long)c->max, (long)c->step, (long)c->def, (long)c->val);
        if (k >= n - 3) { k = at; break; }
    }
    snprintf(b + k, n - k, "]}");
}
// "@3B K <n> [<var> <val>]" taken by the camera task (it owns the devices): "save", "reset" and "get" besides the controls
static portMUX_TYPE s_k_mux = portMUX_INITIALIZER_UNLOCKED;
static char s_kreq[64]; static volatile bool s_kpend;
static void ctl_serve(void) {
    if (!s_present) return;   // kept for after the look (cam_serve), or answered "nocam" there
    char a[64];
    portENTER_CRITICAL(&s_k_mux); const bool pend = s_kpend; if (pend) { memcpy(a, s_kreq, sizeof a); s_kpend = false; } portEXIT_CRITICAL(&s_k_mux);
    if (!pend) return;
    int n = -1, k = 0; char var[24] = ""; long v = 0;
    if (sscanf(a, "%d %n", &n, &k) < 1 || n < 0) return;
    const int got = sscanf(a + k, "%23s %ld", var, &v);
    const char *err = NULL;
    if (got >= 1 && strcmp(var, "get")) {
        if (!strcmp(var, "save")) err = ctl_save(false) ? NULL : "not saved";
        else if (!strcmp(var, "reset")) { for (int i = 0; i < s_nctl; i++) { s_ctl[i].val = s_ctl[i].def; if (s_fd >= 0) ctl_put(&s_ctl[i]); } s_def_div = 2; s_def_q = 70; s_def_fps = 5; err = ctl_save(true) ? NULL : "not reset"; }
        else if (got < 2) err = "value?";
        else { err = ctl_set(var, v, true); if (!err) ESP_LOGI(TAG, "%s = %ld", var, v); }
    }
    char *b = malloc(2400); if (!b) return;
    int m = snprintf(b, 40, "@3B KR %d ", n);
    ctl_json(b + m, 2400 - m - 2, err); m += strlen(b + m); b[m++] = '\n';
    link_send(b, m); free(b);
}
void camcsi_control(const char *a) {
    int n = -1; if (sscanf(a, "%d", &n) < 1 || n < 0) return;
    portENTER_CRITICAL(&s_k_mux); snprintf(s_kreq, sizeof s_kreq, "%s", a); s_kpend = true; portEXIT_CRITICAL(&s_k_mux);
    const creq_t r = { .n = n, .op = OP_CTL };   // the task serves it, or without a camera looks for one first
    if (!s_q || xQueueSend(s_q, &r, 0) != pdTRUE) {
        if (s_present) return;   // the queue full: the task is awake and serves it on its next round
        portENTER_CRITICAL(&s_k_mux); s_kpend = false; portEXIT_CRITICAL(&s_k_mux);
        char b[64]; link_send(b, snprintf(b, sizeof b, "@3B KR %d {\"error\":\"%s\"}\n", n, s_q ? "busy" : "nocam"));
    }
}

// a frame scaled down by div (2 or 4) with the PPA, into s_small
static const char *cam_scale(const uint8_t *src, uint32_t w, uint32_t h, int div) {
    const uint32_t ow = w / div, oh = h / div; const size_t need = (size_t)ow * oh * 2;
    if (!s_ppa) { const ppa_client_config_t pc = { .oper_type = PPA_OPERATION_SRM }; if (ppa_register_client(&pc, &s_ppa) != ESP_OK) { s_ppa = NULL; return "ppa"; } }
    if (s_smallcap < need) {
        free(s_small); s_smallcap = 0;
        const size_t cap = (need + 127) & ~(size_t)127;   // the PPA's output: aligned to the L1 and L2 cache lines
        if (!(s_small = heap_caps_aligned_calloc(128, 1, cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT))) return "nomem";
        s_smallcap = cap;
    }
    const ppa_srm_oper_config_t op = {
        .in = { .buffer = src, .pic_w = w, .pic_h = h, .block_w = w, .block_h = h, .srm_cm = PPA_SRM_COLOR_MODE_RGB565 },
        .out = { .buffer = s_small, .buffer_size = s_smallcap, .pic_w = ow, .pic_h = oh, .srm_cm = PPA_SRM_COLOR_MODE_RGB565 },
        .rotation_angle = PPA_SRM_ROTATION_ANGLE_0, .scale_x = 1.0f / div, .scale_y = 1.0f / div, .mode = PPA_TRANS_MODE_BLOCKING,
    };
    return ppa_do_scale_rotate_mirror(s_ppa, &op) == ESP_OK ? NULL : "scale";
}
// one JPEG into s_out: *len bytes, *w x *h
// skip: frames already waiting (taken before the ask) passed over, 2 for a snapshot, 1 in a stream (it takes them in turn)
static const char *cam_grab(int div, int q, int skip, uint32_t *len, uint32_t *ow, uint32_t *oh) {
    const char *why = cam_open(); if (why) return why;
    // frames taken while the exposure settles are passed over too
    for (int tries = 0;; tries++) {
        if (tries > 120) return "noframe";
        struct v4l2_buffer b = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE, .memory = V4L2_MEMORY_MMAP };
        if (ioctl(s_fd, VIDIOC_DQBUF, &b)) return "dqbuf";
        const bool ok = (b.flags & V4L2_BUF_FLAG_DONE) && !(b.flags & V4L2_BUF_FLAG_ERROR) && b.index < NBUF;
        if (!ok || skip > 0 || esp_timer_get_time() - s_started < SETTLE_US) { if (ok) skip--; ioctl(s_fd, VIDIOC_QBUF, &b); continue; }
        const uint8_t *src = s_buf[b.index]; uint32_t w = s_w, h = s_h; const char *e = NULL;
        if (div > 1) { e = cam_scale(src, w, h, div); src = s_small; w /= div; h /= div; }
        if (!e) {
            const jpeg_encode_cfg_t jc = { .width = w, .height = h, .src_type = JPEG_ENCODE_IN_FORMAT_RGB565,
                                           .sub_sample = JPEG_DOWN_SAMPLING_YUV420, .image_quality = q };
            if (jpeg_encoder_process(s_jpeg, &jc, src, w * h * 2, s_out, s_outcap, len) != ESP_OK) e = "encode";
        }
        ioctl(s_fd, VIDIOC_QBUF, &b);
        *ow = w; *oh = h;
        return e;
    }
}
// the JPEG to the head: "@3B CH <n> <bytes> <crc32> <w> <h>", "@3B CD <n> <base64>" lines in order, "@3B CE <n>"
static bool cam_send(int n, const uint8_t *d, uint32_t len, uint32_t w, uint32_t h) {
    static const char AL[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    char *l = heap_caps_malloc(CHUNK / 3 * 4 + 32, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!l) { char b[40]; link_send(b, snprintf(b, sizeof b, "@3B CX %d nomem\n", n)); return false; }
    int k = snprintf(l, 96, "@3B CH %d %lu %08lx %lu %lu\n", n, (unsigned long)len, (unsigned long)esp_rom_crc32_le(0, d, len), (unsigned long)w, (unsigned long)h);
    if (!link_send_bulk(l, k)) { free(l); return false; }
    for (uint32_t o = 0; o < len; o += CHUNK) {
        const uint32_t m = len - o < CHUNK ? len - o : CHUNK; const uint8_t *in = d + o;
        k = sprintf(l, "@3B CD %d ", n);
        for (uint32_t i = 0; i < m; i += 3) {
            const uint32_t v = in[i] << 16 | (i + 1 < m ? in[i + 1] << 8 : 0) | (i + 2 < m ? in[i + 2] : 0);
            l[k++] = AL[v >> 18 & 63]; l[k++] = AL[v >> 12 & 63];
            l[k++] = i + 1 < m ? AL[v >> 6 & 63] : '='; l[k++] = i + 2 < m ? AL[v & 63] : '=';
        }
        l[k++] = '\n';
        if (!link_send_bulk(l, k)) { ESP_LOGW(TAG, "frame %d: the head stopped reading", n); free(l); return false; }
    }
    const bool ok = link_send_bulk(l, sprintf(l, "@3B CE %d\n", n));
    free(l);
    return ok;
}
// a stream to the head ("@3B S"): its number, size, quality, frame rate cap, and until when it runs (the head repeats
// the line every 2 s while its viewer is there: a viewer gone, a head gone or a lost stop line end it 5 s later)
static portMUX_TYPE s_st_mux = portMUX_INITIALIZER_UNLOCKED;
static struct { int n, div, q, fps; int64_t until; } s_st = { .n = -1 };
#define STREAM_HOLD_US (5 * 1000000LL)

static void snapshot(const creq_t *r) {
    const int64_t t0 = esp_timer_get_time(); uint32_t len = 0, w = 0, h = 0;
    const char *why = g_ota_busy ? "busy" : cam_grab(r->div, r->q, 2, &len, &w, &h);
    if (why) {
        ESP_LOGW(TAG, "snapshot %d: %s", r->n, why);
        if (s_fd < 0 || strcmp(why, "busy")) cam_close();   // a stream that failed is started again on the next ask
        cam_lost(why);
        char b[48]; link_send(b, snprintf(b, sizeof b, "@3B CX %d %s\n", r->n, why));
    } else {
        const int64_t t1 = esp_timer_get_time();
        cam_send(r->n, s_out, len, w, h);
        ESP_LOGI(TAG, "snapshot %d: %lux%lu q%d, %lu bytes, grab %lld ms, sent in %lld ms", r->n, (unsigned long)w, (unsigned long)h, r->q,
                 (unsigned long)len, (long long)(t1 - t0) / 1000, (long long)(esp_timer_get_time() - t1) / 1000);
    }
    s_last = esp_timer_get_time();
}
// the camera looked for on demand: the head asked for a snapshot, a stream or the settings while none was known (none at
// start; a MIPI-CSI cable is not plugged in with the power on, so there is no look while idle). At most once in LOOK_US
static void cam_wanted(void) {
    static int64_t last; static bool looked;
    const int64_t now = esp_timer_get_time();
    if (looked && now - last < LOOK_US) return;
    looked = true; last = now;
    cam_probe(false);
}
// a request taken from the queue: without a camera one is looked for first, "nocam" only if still none
static void cam_serve(const creq_t *r) {
    if (r->op == OP_WAKE) return;
    if (!s_present && !g_ota_busy) cam_wanted();   // not beside an update's flash writes
    if (s_present) { if (r->op == OP_SNAP) snapshot(r); return; }   // a stream or the settings: the loop's next round
    const char *why = g_ota_busy ? "busy" : "nocam";
    char b[64];
    if (r->op == OP_CTL) {
        portENTER_CRITICAL(&s_k_mux); s_kpend = false; portEXIT_CRITICAL(&s_k_mux);
        link_send(b, snprintf(b, sizeof b, "@3B KR %d {\"error\":\"%s\"}\n", r->n, why));
        return;
    }
    if (r->op == OP_STREAM) { portENTER_CRITICAL(&s_st_mux); if (s_st.n == r->n) s_st.until = 0; portEXIT_CRITICAL(&s_st_mux); }
    link_send(b, snprintf(b, sizeof b, "@3B CX %d %s\n", r->n, why));
}
static void cam_task(void *arg) {
    (void)arg;
    int cur = -1; unsigned frames = 0; uint64_t bytes = 0; int64_t since = 0;
    for (;;) {
        ctl_serve();
        portENTER_CRITICAL(&s_st_mux); const int n = s_st.n, div = s_st.div, q = s_st.q, fps = s_st.fps; const int64_t until = s_st.until; portEXIT_CRITICAL(&s_st_mux);
        const int64_t now = esp_timer_get_time();
        const bool on = n >= 0 && now < until && !g_ota_busy && s_present;
        if (cur >= 0 && (!on || n != cur)) {   // the stream that ran ends (its viewer went, or a new one replaces it)
            const double s = (now - since) / 1e6;
            ESP_LOGI(TAG, "stream %d ended: %u frames in %.0f s (%.1f fps, %.0f kbit/s)", cur, frames, s, s > 0 ? frames / s : 0, s > 0 ? bytes * 8 / 1000.0 / s : 0);
            cur = -1;
        }
        creq_t r;
        if (!on) {
            // the stream closed: asleep until asked (no look for the camera while idle); open: woken each second to close it
            if (xQueueReceive(s_q, &r, s_fd >= 0 ? pdMS_TO_TICKS(1000) : portMAX_DELAY) == pdTRUE) { cam_serve(&r); continue; }
            // idle, or a firmware update begun (its flash writes are not to run beside the CSI and ISP DMA)
            if (s_fd >= 0 && (esp_timer_get_time() - s_last > IDLE_US || g_ota_busy)) { cam_close(); ESP_LOGI(TAG, "stream off (%s)", g_ota_busy ? "update" : "idle"); }
            continue;
        }
        if (cur < 0) { cur = n; frames = 0; bytes = 0; since = now; ESP_LOGI(TAG, "stream %d to the head: 1/%d size, q%d, at most %d fps", n, div, q, fps); }
        if (xQueueReceive(s_q, &r, 0) == pdTRUE) cam_serve(&r);   // a snapshot asked meanwhile (a head of its own makes them from the stream)
        uint32_t len = 0, w = 0, h = 0;
        const char *why = cam_grab(div, q, 1, &len, &w, &h);
        bool ok = !why;
        if (why) { char b[48]; link_send(b, snprintf(b, sizeof b, "@3B CX %d %s\n", n, why)); ESP_LOGW(TAG, "stream %d: %s", n, why); cam_close(); cam_lost(why); }
        else if ((ok = cam_send(n, s_out, len, w, h))) { frames++; bytes += len; }
        s_last = esp_timer_get_time();
        if (!ok) { portENTER_CRITICAL(&s_st_mux); if (s_st.n == n) s_st.until = 0; portEXIT_CRITICAL(&s_st_mux); continue; }
        // the frame rate cap: the rest of the frame's time asleep (the search has the core)
        const int64_t next = now + 1000000LL / fps, left = next - esp_timer_get_time();
        if (left >= 1000) vTaskDelay(pdMS_TO_TICKS(left / 1000));
    }
}

void camcsi_request(const char *a) {
    creq_t r = { .n = -1, .div = 1, .q = 80, .op = OP_SNAP };
    if (sscanf(a, "%d %d %d", &r.n, &r.div, &r.q) < 1 || r.n < 0) return;
    if (r.div != 2 && r.div != 4) r.div = 1;
    if (r.q < 1 || r.q > 100) r.q = 80;
    if (!s_q || xQueueSend(s_q, &r, 0) != pdTRUE) { char b[40]; link_send(b, snprintf(b, sizeof b, "@3B CX %d %s\n", r.n, s_q ? "busy" : "nocam")); }   // without a camera the task looks first
}
void camcsi_stream(const char *a) {
    int n = -1, div = 2, q = 70, fps = 0;
    if (sscanf(a, "%d %d %d %d", &n, &div, &q, &fps) < 1 || n < 0) return;
    if (div != 1 && div != 2 && div != 4) div = s_def_div;   // 0: the saved settings (/api/head/camera/control)
    if (q < 1 || q > 100) q = s_def_q;
    if (fps > 30) fps = 30;
    if (fps < 0) fps = s_def_fps;
    portENTER_CRITICAL(&s_st_mux);
    if (fps <= 0) { if (s_st.n == n) s_st.until = 0; }   // "@3B S <n> 0 0 0": stop
    else { s_st.n = n; s_st.div = div; s_st.q = q; s_st.fps = fps; s_st.until = esp_timer_get_time() + STREAM_HOLD_US; }
    portEXIT_CRITICAL(&s_st_mux);
    if (fps > 0) {   // the task out of its wait (without a camera it looks for one, and says "nocam" if none)
        const creq_t r = { .n = n, .op = OP_STREAM };
        if ((!s_q || xQueueSend(s_q, &r, 0) != pdTRUE) && !s_present) {
            portENTER_CRITICAL(&s_st_mux); if (s_st.n == n) s_st.until = 0; portEXIT_CRITICAL(&s_st_mux);
            char b[40]; link_send(b, snprintf(b, sizeof b, "@3B CX %d %s\n", n, s_q ? "busy" : "nocam"));
        }
    }
}

// SDA held low by a sensor caught in the middle of a transfer (a module plugged in while the board runs: the first look
// found nothing until the bus had been clocked): nine SCL pulses let it go, then a STOP
static void sccb_unstick(void) {
    const gpio_config_t g = { .pin_bit_mask = 1ULL << CAM_SCL | 1ULL << CAM_SDA, .mode = GPIO_MODE_INPUT_OUTPUT_OD, .pull_up_en = GPIO_PULLUP_ENABLE };
    gpio_config(&g); gpio_set_level(CAM_SDA, 1); gpio_set_level(CAM_SCL, 1); esp_rom_delay_us(10);
    for (int i = 0; i < 9; i++) { gpio_set_level(CAM_SCL, 0); esp_rom_delay_us(10); gpio_set_level(CAM_SCL, 1); esp_rom_delay_us(10); }
    gpio_set_level(CAM_SDA, 0); esp_rom_delay_us(10); gpio_set_level(CAM_SCL, 1); esp_rom_delay_us(10); gpio_set_level(CAM_SDA, 1); esp_rom_delay_us(10);
    gpio_reset_pin(CAM_SCL); gpio_reset_pin(CAM_SDA);
}

// the sensor looked for: esp_video brought up (its I2C bus and video device, small; nothing streams until asked), or let
// go again when nothing answers. quiet: no line for "none"
static bool cam_probe(bool quiet) {
    static const esp_video_init_csi_config_t csi = {
        .sccb_config = { .init_sccb = true, .i2c_config = { .port = 0, .scl_pin = CAM_SCL, .sda_pin = CAM_SDA }, .freq = CAM_SCCB_HZ },
        .reset_pin = CAM_RST, .pwdn_pin = -1,
    };
    const esp_video_init_config_t cfg = { .csi = &csi };
    esp_log_level_t lv = esp_log_level_get("sc2336"); esp_log_level_set("sc2336", ESP_LOG_NONE); esp_log_level_set("esp_video_init", ESP_LOG_NONE); esp_log_level_set("sccb_i2c", ESP_LOG_NONE);
    esp_err_t e = esp_video_init(&cfg);
    if (e != ESP_OK) { esp_video_deinit(); sccb_unstick(); vTaskDelay(pdMS_TO_TICKS(200)); e = esp_video_init(&cfg); }   // a second look, the bus cleared first
    esp_log_level_set("sc2336", lv); esp_log_level_set("esp_video_init", lv); esp_log_level_set("sccb_i2c", lv);   // no sensor is no error: one line below says so
    int fd = e == ESP_OK ? open(ESP_VIDEO_MIPI_CSI_DEVICE_NAME, O_RDONLY) : -1;
    if (fd < 0) { if (!quiet) ESP_LOGI(TAG, "no camera on the CSI connector"); esp_video_deinit(); return false; }
    struct v4l2_capability cap = { 0 }; struct v4l2_format f = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE };
    ioctl(fd, VIDIOC_QUERYCAP, &cap); ioctl(fd, VIDIOC_G_FMT, &f); close(fd);
    ctl_init(); ctl_load();
    s_present = true;
    ESP_LOGI(TAG, "camera %s, %lux%lu, %d controls: snapshots and video through the head", (const char *)cap.card, (unsigned long)f.fmt.pix.width, (unsigned long)f.fmt.pix.height, s_nctl);
    return true;
}
// the sensor still there (its chip id read over I2C)? Asked only when a frame did not come (cam_lost), not while idle
static bool cam_alive(void) {
    int fd = open(ESP_VIDEO_MIPI_CSI_DEVICE_NAME, O_RDONLY); if (fd < 0) return false;
    esp_cam_sensor_id_t id = { 0 };
    struct v4l2_ext_control c = { .id = ESP_CAM_SENSOR_IOC_G_CHIP_ID, .p_u8 = (uint8_t *)&id, .size = sizeof id };
    struct v4l2_ext_controls cs = { .ctrl_class = V4L2_CTRL_CLASS_ESP_CAM_IOCTL, .count = 1, .controls = &c };
    esp_log_level_t lv = esp_log_level_get("sccb_i2c"); esp_log_level_set("sccb_i2c", ESP_LOG_NONE);
    const bool ok = ioctl(fd, VIDIOC_G_EXT_CTRLS, &cs) == 0 && id.pid;
    esp_log_level_set("sccb_i2c", lv); close(fd);
    return ok;
}
// a grab that got no frame (DQBUF timed out after 1 s, or none came in 120 tries), or a stream the devices would not
// start (open, format, buffers, STREAMON: the sensor's registers are written over SCCB): the sensor asked for its chip id
// at once, so one pulled out (mid-stream, or while idle, there being no look then) is let go on the next use (the stream
// ends, the head's page drops its button). Not for the board's own lacks (memory, the JPEG engine, the PPA, an update)
static void cam_lost(const char *why) {
    static const char *const dev[] = { "dqbuf", "noframe", "open", "gfmt", "sfmt", "reqbufs", "querybuf", "qbuf", "streamon" };
    bool d = false; for (size_t i = 0; i < sizeof dev / sizeof *dev; i++) d = d || !strcmp(why, dev[i]);
    if (!s_present || !d) return;
    if (cam_alive() || cam_alive()) return;   // twice: one I2C hiccup does not drop a camera
    s_present = false; cam_close(); esp_video_deinit();
    ESP_LOGW(TAG, "the camera is gone from the CSI connector (%s)", why);
    // a settings line still waiting (its queue item was lost to a full queue) is answered now, not run on a camera found later
    char a[64]; portENTER_CRITICAL(&s_k_mux); const bool pend = s_kpend; if (pend) { memcpy(a, s_kreq, sizeof a); s_kpend = false; } portEXIT_CRITICAL(&s_k_mux);
    int n = -1; if (pend && sscanf(a, "%d", &n) == 1 && n >= 0) { char b[64]; link_send(b, snprintf(b, sizeof b, "@3B KR %d {\"error\":\"nocam\"}\n", n)); }
}

void camcsi_start(void) {
    // looked for once now (a line either way); after that only when the head asks for the camera while none is known
    // (cam_wanted), and one pulled out is let go when a frame does not come (cam_lost). No look while idle: a MIPI-CSI
    // cable is plugged in with the power off, and a driver bring-up with a reset pulse around the clock is work for nothing
    cam_probe(false);
    s_q = xQueueCreate(2, sizeof(creq_t));
    if (!s_q || xTaskCreatePinnedToCore(cam_task, "camera", 6144, NULL, 3, NULL, APP_CORE) != pdPASS) {
        ESP_LOGE(TAG, "no memory for the camera task");
        if (s_q) { vQueueDelete(s_q); s_q = NULL; }   // no queue: every request answered "nocam" at once
        if (s_present) { s_present = false; esp_video_deinit(); }
    }
}
