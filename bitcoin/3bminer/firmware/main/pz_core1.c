// The walk's hot code a second time, for core 1 (the classic ESP32: see pz_walk in pz_engine.c)
#define PZ_B 1
#define fe_add fe_add_b
#define fe_sub fe_sub_b
#define pz_fe_mul pz_fe_mul_b
#define pz_fe_sqr pz_fe_sqr_b
#define pz_rmd32 pz_rmd32_b
#include "pz_field.c"
#include "pz_engine.c"
