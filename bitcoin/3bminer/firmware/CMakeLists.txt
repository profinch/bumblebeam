cmake_minimum_required(VERSION 3.16)
# the P4 (ESP-IDF 5.5) builds with a patched copy of that IDF's usb component (vendor/README.md): a project component of
# the same name takes the IDF one's place. Only for the P4: the other boards are on ESP-IDF 5.3.2
if(IDF_TARGET STREQUAL "esp32p4")
    list(APPEND EXTRA_COMPONENT_DIRS "${CMAKE_CURRENT_LIST_DIR}/vendor/idf-5.5")
endif()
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
