#include "chiptemp.h"
#include "sdkconfig.h"
#include "soc/soc_caps.h"
#include <math.h>
#include <stdbool.h>
#ifdef CONFIG_BOARD_HAS_DISPLAY
#include "display.h"
void chip_temp_update(void) { }
float chip_temp(void) { return display_temp(); }
#elif SOC_TEMP_SENSOR_SUPPORTED
#include "driver/temperature_sensor.h"
static temperature_sensor_handle_t s_ts; static bool s_tried; static volatile float s_temp = NAN;
void chip_temp_update(void) {
    if (!s_tried) { s_tried = true;   // 20..100 C: a mining chip's range (the sensor is most accurate inside the range chosen)
        temperature_sensor_config_t c = TEMPERATURE_SENSOR_CONFIG_DEFAULT(20, 100);
        if (temperature_sensor_install(&c, &s_ts) != ESP_OK || temperature_sensor_enable(s_ts) != ESP_OK) s_ts = NULL; }
    float t; if (s_ts && temperature_sensor_get_celsius(s_ts, &t) == ESP_OK) s_temp = t;
}
float chip_temp(void) { return s_temp; }
#else
void chip_temp_update(void) { }
float chip_temp(void) { return NAN; }
#endif
