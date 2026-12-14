# usbscan: test image for the ESP32-P4 Mini's USB host (step 1 of head mode). Lists what sits on the USB 2.0 OTG HS port,
# the CH334 hub on the EXT board included, and what each device is. Needs ESP-IDF 5.5 (external hubs). Not 3BMiner.
cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(usbscan)
