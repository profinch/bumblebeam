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
#include "linux/videodev2.h"
#include "driver/jpeg_encode.h"
#include "driver/ppa.h"
#include "driver/gpio.h"
#include "esp_rom_sys.h"
#include <fcntl.h>
#include <unistd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
static const char *TAG = "camera";

// The camera connector's SCCB (I2C) lines on the Wireless-Tag carrier: GPIO7 SDA, GPIO8 SCL (the pins of Espressif's P4
// boards too). The module has its own 24 MHz clock, and the sensor answers with no reset or power-down line driven from here
#define CAM_SDA 7
#define CAM_SCL 8
#define CAM_SCCB_HZ 100000
#define NBUF 2
#define SETTLE_US (800 * 1000)     // after the stream starts: auto exposure and white balance settle before the first frame is taken
#define IDLE_US (5 * 1000000LL)    // the stream (and its buffers) closed this long after the last snapshot
#define CHUNK 3072                 // image bytes a "@3B CD" line (4096 base64 characters)

typedef struct { int n, div, q; } creq_t;
static bool s_present;
static QueueHandle_t s_q;
// the open stream: its device, mapped frame buffers, the JPEG engine and the scaled copy; all let go after IDLE_US
static int s_fd = -1; static uint8_t *s_buf[NBUF]; static uint32_t s_buflen[NBUF];
static uint32_t s_w, s_h; static int64_t s_started, s_last;
static jpeg_encoder_handle_t s_jpeg; static uint8_t *s_out; static size_t s_outcap;
static ppa_client_handle_t s_ppa; static uint8_t *s_small; static size_t s_smallcap;

bool camcsi_present(void) { return s_present; }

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
    ESP_LOGI(TAG, "stream on: %lux%lu", (unsigned long)s_w, (unsigned long)s_h);
    return NULL;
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
        char b[48]; link_send(b, snprintf(b, sizeof b, "@3B CX %d %s\n", r->n, why));
    } else {
        const int64_t t1 = esp_timer_get_time();
        cam_send(r->n, s_out, len, w, h);
        ESP_LOGI(TAG, "snapshot %d: %lux%lu q%d, %lu bytes, grab %lld ms, sent in %lld ms", r->n, (unsigned long)w, (unsigned long)h, r->q,
                 (unsigned long)len, (long long)(t1 - t0) / 1000, (long long)(esp_timer_get_time() - t1) / 1000);
    }
    s_last = esp_timer_get_time();
}
static void cam_task(void *arg) {
    (void)arg;
    int cur = -1; unsigned frames = 0; uint64_t bytes = 0; int64_t since = 0;
    for (;;) {
        portENTER_CRITICAL(&s_st_mux); const int n = s_st.n, div = s_st.div, q = s_st.q, fps = s_st.fps; const int64_t until = s_st.until; portEXIT_CRITICAL(&s_st_mux);
        const int64_t now = esp_timer_get_time();
        const bool on = n >= 0 && now < until && !g_ota_busy;
        if (cur >= 0 && (!on || n != cur)) {   // the stream that ran ends (its viewer went, or a new one replaces it)
            const double s = (now - since) / 1e6;
            ESP_LOGI(TAG, "stream %d ended: %u frames in %.0f s (%.1f fps, %.0f kbit/s)", cur, frames, s, s > 0 ? frames / s : 0, s > 0 ? bytes * 8 / 1000.0 / s : 0);
            cur = -1;
        }
        creq_t r;
        if (!on) {
            if (xQueueReceive(s_q, &r, s_fd >= 0 ? pdMS_TO_TICKS(1000) : portMAX_DELAY) == pdTRUE) { if (r.n >= 0) snapshot(&r); continue; }
            // idle, or a firmware update begun (its flash writes are not to run beside the CSI and ISP DMA)
            if (s_fd >= 0 && (esp_timer_get_time() - s_last > IDLE_US || g_ota_busy)) { cam_close(); ESP_LOGI(TAG, "stream off (%s)", g_ota_busy ? "update" : "idle"); }
            continue;
        }
        if (cur < 0) { cur = n; frames = 0; bytes = 0; since = now; ESP_LOGI(TAG, "stream %d to the head: 1/%d size, q%d, at most %d fps", n, div, q, fps); }
        if (xQueueReceive(s_q, &r, 0) == pdTRUE && r.n >= 0) snapshot(&r);   // a snapshot asked meanwhile (a head of its own makes them from the stream)
        uint32_t len = 0, w = 0, h = 0;
        const char *why = cam_grab(div, q, 1, &len, &w, &h);
        bool ok = !why;
        if (why) { char b[48]; link_send(b, snprintf(b, sizeof b, "@3B CX %d %s\n", n, why)); ESP_LOGW(TAG, "stream %d: %s", n, why); cam_close(); }
        else if ((ok = cam_send(n, s_out, len, w, h))) { frames++; bytes += len; }
        s_last = esp_timer_get_time();
        if (!ok) { portENTER_CRITICAL(&s_st_mux); if (s_st.n == n) s_st.until = 0; portEXIT_CRITICAL(&s_st_mux); continue; }
        // the frame rate cap: the rest of the frame's time asleep (the search has the core)
        const int64_t next = now + 1000000LL / fps, left = next - esp_timer_get_time();
        if (left >= 1000) vTaskDelay(pdMS_TO_TICKS(left / 1000));
    }
}

void camcsi_request(const char *a) {
    creq_t r = { .n = -1, .div = 1, .q = 80 };
    if (sscanf(a, "%d %d %d", &r.n, &r.div, &r.q) < 1 || r.n < 0) return;
    if (r.div != 2 && r.div != 4) r.div = 1;
    if (r.q < 1 || r.q > 100) r.q = 80;
    const char *why = !s_present ? "nocam" : !s_q || xQueueSend(s_q, &r, 0) != pdTRUE ? "busy" : NULL;
    if (why) { char b[40]; link_send(b, snprintf(b, sizeof b, "@3B CX %d %s\n", r.n, why)); }
}
void camcsi_stream(const char *a) {
    int n = -1, div = 2, q = 70, fps = 0;
    if (sscanf(a, "%d %d %d %d", &n, &div, &q, &fps) < 1 || n < 0) return;
    if (!s_present) { char b[40]; link_send(b, snprintf(b, sizeof b, "@3B CX %d nocam\n", n)); return; }
    if (div != 1 && div != 4) div = 2;
    if (q < 1 || q > 100) q = 70;
    if (fps > 30) fps = 30;
    portENTER_CRITICAL(&s_st_mux);
    if (fps <= 0) { if (s_st.n == n) s_st.until = 0; }   // "@3B S <n> 0 0 0": stop
    else { s_st.n = n; s_st.div = div; s_st.q = q; s_st.fps = fps; s_st.until = esp_timer_get_time() + STREAM_HOLD_US; }
    portEXIT_CRITICAL(&s_st_mux);
    if (fps > 0 && s_q) { const creq_t wake = { .n = -1 }; xQueueSend(s_q, &wake, 0); }   // the task out of its wait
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

void camcsi_start(void) {
    static const esp_video_init_csi_config_t csi = {
        .sccb_config = { .init_sccb = true, .i2c_config = { .port = 0, .scl_pin = CAM_SCL, .sda_pin = CAM_SDA }, .freq = CAM_SCCB_HZ },
        .reset_pin = -1, .pwdn_pin = -1,
    };
    const esp_video_init_config_t cfg = { .csi = &csi };
    // the sensor looked for once: its I2C bus and the video device stay registered (small), nothing streams until asked
    esp_log_level_t lv = esp_log_level_get("sc2336"); esp_log_level_set("sc2336", ESP_LOG_NONE); esp_log_level_set("esp_video_init", ESP_LOG_NONE); esp_log_level_set("sccb_i2c", ESP_LOG_NONE);
    esp_err_t e = esp_video_init(&cfg);
    if (e != ESP_OK) { esp_video_deinit(); sccb_unstick(); vTaskDelay(pdMS_TO_TICKS(200)); e = esp_video_init(&cfg); }   // a second look, the bus cleared first
    esp_log_level_set("sc2336", lv); esp_log_level_set("esp_video_init", lv); esp_log_level_set("sccb_i2c", lv);   // no sensor is no error: one line below says so
    if (e != ESP_OK) { ESP_LOGI(TAG, "no camera on the CSI connector (%s)", esp_err_to_name(e)); esp_video_deinit(); return; }
    int fd = open(ESP_VIDEO_MIPI_CSI_DEVICE_NAME, O_RDONLY);
    if (fd < 0) { ESP_LOGI(TAG, "no camera on the CSI connector"); esp_video_deinit(); return; }
    struct v4l2_capability cap = { 0 }; struct v4l2_format f = { .type = V4L2_BUF_TYPE_VIDEO_CAPTURE };
    ioctl(fd, VIDIOC_QUERYCAP, &cap); ioctl(fd, VIDIOC_G_FMT, &f); close(fd);
    s_q = xQueueCreate(2, sizeof(creq_t));
    if (!s_q || xTaskCreatePinnedToCore(cam_task, "camera", 6144, NULL, 3, NULL, APP_CORE) != pdPASS) { ESP_LOGE(TAG, "no memory for the camera task"); return; }
    s_present = true;
    ESP_LOGI(TAG, "camera %s, %lux%lu: snapshots through the head", (const char *)cap.card, (unsigned long)f.fmt.pix.width, (unsigned long)f.fmt.pix.height);
}
