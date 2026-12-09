# The CH340 on the ESP32-CAM-MB: its Windows driver takes only the first port reconfiguration after open. prepare(port)
# sets 115200 once by hand and makes pyserial swallow the later reconfiguration errors (the port keeps 115200).
# Used by serlog.py and esptool_ch340fix.py.
import serial, serial.serialwin32 as sw
def prepare(port):
    s = serial.Serial(); s.port = port; s.baudrate = 9600; s.dtr = False; s.rts = False; s.open(); s.baudrate = 115200; s.close()
    orig = sw.Serial._reconfigure_port
    def reconf(self, *a, **k):
        try: orig(self, *a, **k)
        except serial.SerialException as e:
            if '31' not in str(e): raise
    sw.Serial._reconfigure_port = reconf
