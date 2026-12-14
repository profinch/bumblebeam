// usbscan: the P4 as a USB host. Prints each device that comes and goes (address, parent hub and port, speed, VID:PID,
// class, strings, interfaces, what it likely is) and a table of all devices every 30 s.
#include <stdio.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "usb/usb_host.h"
#include "hal/usb_dwc_ll.h"
#include "freertos/queue.h"

#ifndef USBSCAN_HUB_LOG
#define USBSCAN_HUB_LOG ESP_LOG_INFO  // ESP_LOG_DEBUG shows every port step of the hub driver
#endif
#include "usb/cdc_acm_host.h"
#include "usb/vcp_cp210x.h"

// step 2: open each board's serial port behind the hub and print what it says, one line at a time, tagged by hub port
typedef struct { uint8_t addr, port; uint16_t vid, pid; } newdev_t;
static QueueHandle_t newdevs;
typedef struct { uint8_t port; char line[200]; int n; } serport_t;
static serport_t ports[8];

static usb_host_client_handle_t client;

static const char *speed_name(usb_speed_t s) {
    return s == USB_SPEED_HIGH ? "high" : s == USB_SPEED_FULL ? "full" : s == USB_SPEED_LOW ? "low" : "?";
}

// what a VID:PID most likely is, for the boards we have
static const char *guess(uint16_t vid, uint16_t pid, uint8_t cls) {
    if (cls == USB_CLASS_HUB) return "hub";
    if (vid == 0x303a && pid == 0x1001) return "Espressif USB Serial/JTAG (C3/C6/S3/P4 native USB)";
    if (vid == 0x303a) return "Espressif USB (TinyUSB / bootloader)";
    if (vid == 0x10c4 && pid == 0xea60) return "CP210x USB-UART (classic ESP32 devkit)";
    if (vid == 0x1a86 && pid == 0x7523) return "CH340 USB-UART";
    if (vid == 0x1a86 && (pid == 0x55d3 || pid == 0x55d4)) return "CH343/CH9102 USB-UART";
    if (vid == 0x1a86) return "WCH device";
    if (vid == 0x0403) return "FTDI USB-UART";
    return "";
}

static void str_print(const char *what, const usb_str_desc_t *s) {
    if (!s) return;
    char buf[64]; int n = 0;
    for (int i = 0; i < (s->bLength - 2) / 2 && n < (int)sizeof buf - 1; i++) {
        uint16_t c = s->wData[i];
        buf[n++] = (c >= 0x20 && c < 0x7f) ? (char)c : '?';
    }
    buf[n] = 0;
    printf("    %s: %s\n", what, buf);
}

static int describe(uint8_t addr, bool full) {
    int port_num = 0;
    usb_device_handle_t dev;
    if (usb_host_device_open(client, addr, &dev) != ESP_OK) { printf("  addr %u: cannot open\n", addr); return 0; }
    usb_device_info_t info; const usb_device_desc_t *dd;
    usb_host_device_info(dev, &info);
    usb_host_get_device_descriptor(dev, &dd);
    char parent[32] = "root port";
    if (info.parent.dev_hdl) {
        usb_device_info_t pi;
        if (usb_host_device_info(info.parent.dev_hdl, &pi) == ESP_OK)
            snprintf(parent, sizeof parent, "hub addr %u port %u", pi.dev_addr, info.parent.port_num);
        port_num = info.parent.port_num;
    }
    printf("  addr %-2u %-16s %-4s %04x:%04x class %02x  %s\n", addr, parent, speed_name(info.speed),
           dd->idVendor, dd->idProduct, dd->bDeviceClass, guess(dd->idVendor, dd->idProduct, dd->bDeviceClass));
    if (full) {
        str_print("manufacturer", info.str_desc_manufacturer);
        str_print("product", info.str_desc_product);
        str_print("serial", info.str_desc_serial_num);
        const usb_config_desc_t *cd;
        if (usb_host_get_active_config_descriptor(dev, &cd) == ESP_OK) {
            int off = 0; const usb_standard_desc_t *d = (const usb_standard_desc_t *)cd;
            while ((d = usb_parse_next_descriptor_of_type(d, cd->wTotalLength, USB_B_DESCRIPTOR_TYPE_INTERFACE, &off))) {
                const usb_intf_desc_t *in = (const usb_intf_desc_t *)d;
                printf("    interface %u alt %u: class %02x/%02x/%02x, %u endpoints\n", in->bInterfaceNumber,
                       in->bAlternateSetting, in->bInterfaceClass, in->bInterfaceSubClass, in->bInterfaceProtocol,
                       in->bNumEndpoints);
            }
        }
    }
    if (full && dd->bDeviceClass != USB_CLASS_HUB) {
        newdev_t nd = { addr, (uint8_t)port_num, dd->idVendor, dd->idProduct };
        xQueueSend(newdevs, &nd, 0);
    }
    usb_host_device_close(client, dev);
    return port_num;
}

static void list_all(void) {
    uint8_t addrs[32]; int n = 0;
    usb_host_device_addr_list_fill(sizeof addrs, addrs, &n);
    printf("=== %d USB device(s), %lu s up\n", n, (unsigned long)(xTaskGetTickCount() / configTICK_RATE_HZ));
    for (int i = 0; i < n; i++) describe(addrs[i], false);
}

static void client_cb(const usb_host_client_event_msg_t *m, void *arg) {
    if (m->event == USB_HOST_CLIENT_EVENT_NEW_DEV) {
        printf(">>> new device, addr %u\n", m->new_dev.address);
        describe(m->new_dev.address, true);
    } else if (m->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
        printf("<<< a device is gone\n");
    }
}

static bool on_rx(const uint8_t *d, size_t n, void *arg) {
    serport_t *sp = arg;
    for (size_t i = 0; i < n; i++) {
        char c = d[i];
        if (c == '\n' || sp->n == (int)sizeof sp->line - 1) {
            sp->line[sp->n] = 0;
            if (sp->n) printf("[port %u] %s\n", sp->port, sp->line);
            sp->n = 0;
        } else if (c != '\r') sp->line[sp->n++] = c;
    }
    return true;
}

static void on_event(const cdc_acm_host_dev_event_data_t *e, void *arg) {
    serport_t *sp = arg;
    if (e->type == CDC_ACM_HOST_DEVICE_DISCONNECTED) {
        printf("[port %u] serial closed (device gone)\n", sp->port);
        cdc_acm_host_close(e->data.cdc_hdl);
    }
}

static void open_serial(const newdev_t *nd) {
    serport_t *sp = &ports[nd->port & 7];
    sp->port = nd->port; sp->n = 0;
    cdc_acm_dev_hdl_t h = NULL; esp_err_t err;
    if (nd->vid == 0x10c4) {
        cdc_acm_host_device_config_t dc = { .connection_timeout_ms = 1000, .out_buffer_size = 256, .in_buffer_size = 512,
                                            .event_cb = on_event, .data_cb = on_rx, .user_arg = sp };
        err = cp210x_vcp_open(nd->pid, 0, &dc, &h);
    } else {
        // USB Serial/JTAG: open its data interface (1) straight, without the CDC notification endpoint: one host channel
        // less per board (the P4's controller has a fixed number, each open endpoint holds one). It has no baud to set.
        uint8_t intf = nd->vid == 0x303a ? 1 : 0;
        cdc_acm_host_open_config_t oc = { .vid = nd->vid, .pid = nd->pid, .interface_idx = intf, .dev_addr = nd->addr,
                                          .connection_timeout_ms = 1000, .out_buffer_size = 256, .in_buffer_size = 512,
                                          .event_cb = on_event, .data_cb = on_rx, .user_arg = sp };
        err = cdc_acm_host_open(&oc, &h);
    }
    if (err != ESP_OK) { printf("[port %u] serial open failed: %s\n", nd->port, esp_err_to_name(err)); return; }
    if (nd->vid != 0x303a) {  // a USB-UART bridge: 115200 8N1 like 3BMiner's UART log (USB Serial/JTAG has no baud)
        cdc_acm_line_coding_t lc = { .dwDTERate = 115200, .bCharFormat = 0, .bParityType = 0, .bDataBits = 8 };
        esp_err_t e2 = cdc_acm_host_line_coding_set(h, &lc);
        if (e2 != ESP_OK) printf("[port %u] line coding: %s\n", nd->port, esp_err_to_name(e2));
    }
    printf("[port %u] serial open (%04x:%04x, addr %u)\n", nd->port, nd->vid, nd->pid, nd->addr);
}

static void serial_task(void *arg) {
    newdev_t nd;
    for (;;) if (xQueueReceive(newdevs, &nd, portMAX_DELAY)) open_serial(&nd);
}

static void lib_task(void *arg) {
    for (;;) {
        uint32_t flags;
        usb_host_lib_handle_events(portMAX_DELAY, &flags);
        if (flags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS) usb_host_device_free_all();
    }
}

static void client_task(void *arg) {
    usb_host_client_config_t cc = { .is_synchronous = false, .max_num_event_msg = 16,
                                    .async = { .client_event_callback = client_cb, .callback_arg = NULL } };
    ESP_ERROR_CHECK(usb_host_client_register(&cc, &client));
    TickType_t last = xTaskGetTickCount();
    for (;;) {
        usb_host_client_handle_events(client, pdMS_TO_TICKS(500));
        if (xTaskGetTickCount() - last >= pdMS_TO_TICKS(30000)) { last = xTaskGetTickCount(); list_all(); }
    }
}

void app_main(void) {
    vTaskDelay(pdMS_TO_TICKS(6000));  // time to open the serial port after a reset
    // the hub driver's own story: ports, power, resets, enumeration
    static const char *tags[] = {"HUB", "EXT_HUB", "EXT_PORT", "ENUM"};
    for (int i = 0; i < 4; i++) esp_log_level_set(tags[i], USBSCAN_HUB_LOG);
    printf("usbscan: ESP32-P4 USB host on the OTG HS port\n");
    // The CH334 hub is High Speed, our boards are Full Speed (USB 1.1), and IDF 5.5 has no transaction translator for
    // FS devices behind an HS hub. So the host runs Full Speed only (HCFG.FSLSSupp, set before the root port gets power):
    // the hub then connects as an FS hub and passes FS devices on without a TT. 12 Mbit/s is plenty for slice hand-offs.
    usb_host_config_t hc = { .skip_phy_setup = false, .root_port_unpowered = true, .intr_flags = ESP_INTR_FLAG_LEVEL1 };
    ESP_ERROR_CHECK(usb_host_install(&hc));
    usb_dwc_ll_hcfg_set_fsls_supp_only(USB_DWC_LL_GET_HW(0));
    // (the controller's registers read only after usb_host_install: its clock is off before)
    printf("usbscan: %d host channels\n", usb_dwc_ll_ghwcfg_get_channel_num(USB_DWC_LL_GET_HW(0)));
    newdevs = xQueueCreate(8, sizeof(newdev_t));
    ESP_ERROR_CHECK(cdc_acm_host_install(NULL));
    xTaskCreatePinnedToCore(serial_task, "usb_ser", 4096, NULL, 4, NULL, 1);
    ESP_ERROR_CHECK(usb_host_lib_set_root_port_power(true));
    xTaskCreatePinnedToCore(lib_task, "usb_lib", 4096, NULL, 6, NULL, 0);
    xTaskCreatePinnedToCore(client_task, "usb_cli", 6144, NULL, 5, NULL, 0);
}
