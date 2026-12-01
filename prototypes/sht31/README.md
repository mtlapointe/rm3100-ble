# SHT31-D bus test (PROTOTYPE, throwaway)

Question: does the SHT31-D work on the same I2C bus as the RM3100, with both sensors polled at once?

1. Flash `sht31_proto/sht31_proto.ino` (ESP32 Dev Module, no extra libraries). It replaces the production firmware until you re-flash `firmware/rm3100_esp32`.
2. Open `sht31_proto.html` in desktop Chrome (double-click is fine), then click **Connect USB**. **Demo** simulates a device.
3. Work through the **Checks** panel. Leave it running for a few minutes, try RM3100 at 50 Hz and the SHT at 100 ms, then run the heater test.

USB output is plain JSON lines, so PuTTY at 115200 also works: type `help`.

Once you have a verdict, move the driver into the real firmware and keep this folder only on a throwaway branch.
