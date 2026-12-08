# esptool for a CH340 whose Windows driver accepts only the first port reconfiguration after open:
# set 115200 once by hand, then let esptool run with reconfiguration errors swallowed (the port keeps 115200)
import sys, ch340
ch340.prepare(sys.argv[sys.argv.index('--port') + 1])
import esptool
esptool.main(sys.argv[1:])
