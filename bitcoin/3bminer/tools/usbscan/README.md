# usbscan

A test image for the ESP32-P4 Mini as a USB host: step 1 of head mode, where the P4 hands puzzle slices over USB to
boards without Wi-Fi. Not 3BMiner: it goes into ota_0 over USB and the board's settings (NVS) are not touched.

What it shows on the P4's log (its own USB-C, USB Serial/JTAG):
- every device on the OTG HS port: the CH334 hub on the EXT board (right switch to the right, "hub") and what sits on its
  four ports: address, hub port, speed, VID:PID, strings, interfaces, a guess at the board;
- then it opens each board's serial port through the hub and prints its 3BMiner log, tagged `[port N]`.

Found on 2026-12-14 (four boards on the hub: two C3 SuperMini, the WROVER's CH343, a DevKitC's CP2102):
- **Full Speed only.** The CH334 is a High Speed hub and our boards are Full Speed (USB 1.1). ESP-IDF 5.5 has no
  transaction translator, so at High Speed every board behind the hub is refused ("Connected device is FS, transaction
  translator (TT) is not supported"). With HCFG.FSLSSupp set before the root port gets power the hub connects at Full
  Speed and passes the boards on. 12 Mbit/s is plenty for slices.
- **16 host channels**, one per open endpoint (EP0 of each device, the hub's interrupt pipe, each data pipe). A CDC board
  takes EP0 + notification + bulk in + bulk out = 4; four boards and the hub went over. USB Serial/JTAG boards are opened
  at their data interface (1) without the notification pipe: 3 each. A second hub level will run out again: plan on
  ~4 boards per P4 with today's drivers, or share pipes.
- Opening the ports resets nothing (the drivers do not touch DTR/RTS) and the boards keep their speed while the P4 reads them.

Build with ESP-IDF 5.5 (external hubs; 3BMiner itself is on 5.3.2):

    . ~/esp/esp-idf-v5.5/export.sh
    idf.py -B <build dir> -DSDKCONFIG=<build dir>/sdkconfig build
    esptool -p <P4 port> --chip esp32p4 write-flash 0x10000 <build dir>/usbscan.bin
    esptool -p <P4 port> --chip esp32p4 erase-region 0xe000 0x2000     # otadata: boot ota_0

Back to 3BMiner: write its p4-mini image to 0x10000 the same way.
