#pragma once
// The die's temperature: the display boards read it in display.c, the other chips with a sensor (S3, C3, C6) here, from
// the main loop; the classic ESP32 has none (NAN)
void chip_temp_update(void);   // read the sensor now (the main loop, every 5-30 s); installs it on the first call
float chip_temp(void);         // the last reading in C, NAN where there is none
