cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(3bminer)
# ESP-IDF 5.5 on the P4: esp_clk_init() switches the CPU clock in an IRAM function with the external memory's cache
# suspended, but at -O2 (COMPILER_OPTIMIZATION_PERF) GCC inlines that static function into esp_clk_init(), which runs
# from flash: the start then dies with "Cache error" right after the PSRAM test. No inlining in that one file
if(IDF_TARGET STREQUAL "esp32p4")
    idf_component_get_property(sys_lib esp_system COMPONENT_LIB)
    set_source_files_properties("$ENV{IDF_PATH}/components/esp_system/port/soc/esp32p4/clk.c" TARGET_DIRECTORY ${sys_lib}
                                PROPERTIES COMPILE_OPTIONS "-fno-inline")
endif()
