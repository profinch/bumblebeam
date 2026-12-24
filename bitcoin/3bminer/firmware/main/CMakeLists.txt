set(srcs "main.c" "netcheck.c" "cfgblob.c" "led.c" "logbuf.c" "sha256.c" "config.c" "wifi.c" "job.c" "stratum.c" "miner.c" "web.c" "camera.c" "history.c" "addr.c" "swarm.c" "chiptemp.c")
if(CONFIG_PUZZLE)
    list(APPEND srcs "puzzle.c" "pz_field.c" "pz_engine.c" "pz_bprx.c" "link.c")   # puzzle mode (Kconfig PUZZLE)
    if(IDF_TARGET STREQUAL "esp32" OR IDF_TARGET STREQUAL "esp32s3")
        list(APPEND srcs "pz_xt.S")   # its hot pieces in Xtensa (tools/gen_pz_xt.py)
        if(CONFIG_PZ_CORE1_COPY)
            list(APPEND srcs "pz_core1.c")   # the hot code again for core 1 (Kconfig PZ_CORE1_COPY)
        endif()
    else()
        list(APPEND srcs "pz_rv.S")   # RISC-V: the field's add and sub
    endif()
endif()
set(reqs nvs_flash esp_wifi esp_netif esp_event esp_http_server app_update esp_timer esp_hw_support driver lwip fatfs sdmmc esp-tls mbedtls esp_lcd esp_http_client esp_adc bootloader_support esp_mm)
# ESP-IDF 6 has cJSON as a managed component (espressif/cjson), 5.x as its own json
if(IDF_VERSION_MAJOR GREATER_EQUAL 6)
    list(APPEND reqs espressif__cjson esp_driver_gpio esp_driver_rmt esp_driver_tsens esp_driver_usb_serial_jtag esp_driver_uart esp_driver_ledc esp_driver_spi esp_driver_i2c esp_driver_gptimer)   # and its drivers no longer come with `driver`
else()
    list(APPEND reqs json)
endif()
if(NOT IDF_TARGET STREQUAL "esp32s31")
    list(APPEND reqs espressif__esp32-camera)   # the S31 builds with ESP-IDF 6.1 (boards/weact-s31/idf) and no camera component
endif()
if(CONFIG_BOARD_HAS_CSI_CAMERA)
    list(APPEND srcs "camcsi.c")   # the CSI camera's snapshots through the head (camcsi.h); esp_video from the board's idf_component.yml
endif()
if(IDF_TARGET STREQUAL "esp32p4")
    list(APPEND reqs esp_driver_jpeg esp_driver_ppa)   # camcsi.c's JPEG engine and scaler (requirements cannot follow sdkconfig: by target)
endif()
if(CONFIG_PZ_HEAD)
    list(APPEND srcs "head.c")   # head mode: the boards on the P4's USB hub (Kconfig PZ_HEAD, ESP-IDF 5.5)
    list(APPEND reqs usb hal)
endif()
if(IDF_TARGET STREQUAL "esp32")
    list(APPEND srcs "mine.S" "mine2.S" "sha_s3.S")   # the classic ESP32's SHA engine kernels; the software hasher (from flash here)
elseif(IDF_TARGET STREQUAL "esp32s3")
    list(APPEND srcs "hwsha.c" "hwsha_s3.S" "sha_s3.S")   # the S3's engine, continued from a midstate; its software hasher
elseif(IDF_TARGET STREQUAL "esp32c3" OR IDF_TARGET STREQUAL "esp32c6" OR IDF_TARGET STREQUAL "esp32p4" OR IDF_TARGET STREQUAL "esp32s31")
    list(APPEND srcs "hwsha.c")   # the same engine design on the C3, C6 and P4, its loop in C
endif()
if(CONFIG_BOARD_HAS_DISPLAY)
    list(APPEND srcs "display.c" "screens.c" "gfx.c" "fonts.c" "bee.c" "mpool.c")   # the screen and the mempool data it shows
endif()
if(CONFIG_PUZZLE AND "$ENV{PZ_BENCH}" STREQUAL "1")   # tools/build.sh builds it in build/<board>-bench, never in a release build dir
    list(APPEND srcs "pz_bench.c")   # bench build: the walk timed, no pool
endif()
idf_component_register(SRCS ${srcs}
                       LDFRAGMENTS "linker.lf"
                       INCLUDE_DIRS "."
                       REQUIRES ${reqs})

# The ESP32-P4's RISC-V cores have the Zbb bit-manipulation extension (rotates, andn, byte swap): rotate-heavy RIPEMD-160
# and SHA-256, and the field, compile smaller and faster with it (the -march adds Zba too, the same v3.x-only switch). The toolchain's default -march for the P4 leaves it
# out (and carries the PIE custom extensions, which these files do not use), so it is added per hot file. Measured on a
# P4 v3.2: RIPEMD-160 2,059 -> 1,364 cycles. Gated so a P4 without Zbb can turn it off.
if(CONFIG_PUZZLE AND CONFIG_PZ_RISCV_ZBB)
    set_source_files_properties(pz_engine.c pz_field.c sha256.c PROPERTIES COMPILE_OPTIONS "-march=rv32imafc_zicsr_zifencei_zba_zbb")
endif()
if(CONFIG_PUZZLE AND "$ENV{PZ_BENCH}" STREQUAL "1")
    target_compile_definitions(${COMPONENT_LIB} PRIVATE PZ_BENCH=1)
endif()
# web pages: www/index.html (built from ../../web/ by web/build.py) and the favicon, gzipped at build time and served with Content-Encoding: gzip
foreach(f index.html favicon.svg)
    set(out "${CMAKE_CURRENT_BINARY_DIR}/${f}.gz")
    add_custom_command(OUTPUT "${out}" COMMAND python3 "${COMPONENT_DIR}/../../tools/gzip_www.py" "${COMPONENT_DIR}/www/${f}" "${out}"
                       DEPENDS "${COMPONENT_DIR}/www/${f}" VERBATIM)
    add_custom_target(www_${f} DEPENDS "${out}")
    target_add_binary_data(${COMPONENT_LIB} "${out}" BINARY DEPENDS www_${f})
endforeach()
