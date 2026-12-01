# RM3100 BLE magnetometer

A PNI RM3100 3-axis magnetometer on an ESP32, streamed over Bluetooth LE and USB, with a phone web app for live plotting, rate control and logging. An optional SHT31-D on the same I2C bus adds Temperature and Humidity as background context for the readings.

```
RM3100 ──I2C──> ESP32 ──BLE (Nordic UART)──> Web app (Android Chrome)
                      └─USB serial──────────> Web app (desktop Chrome) / tools/rm3100.py / your app
```

The serial protocol copies the framing of the Umbra Magnetometer Sun Sensor: SLIP-style `0x7E`/`0x7D` frames with CRC-16/CCITT-FALSE, and MSS-style command and response packets. The spec is in **[docs/PROTOCOL.md](docs/PROTOCOL.md)**.

| Folder | What's in it |
| --- | --- |
| `firmware/rm3100_esp32/` | The Arduino sketch: `.ino`, plus `frame.h`, `protocol.h`, `rm3100.h` and `sht31.h` |
| `web/` | The web app (no build step), deployed to GitHub Pages |
| `tools/rm3100.py` | A Python reference reader that logs to CSV, and a codec self-test |
| `docs/PROTOCOL.md` | The serial interface spec |

## Firmware

1. In Arduino IDE 2, set the board to **ESP32 Dev Module** (Espressif ESP32 core 3.x).
2. In Library Manager, install **NimBLE-Arduino** (2.x).
3. Open `firmware/rm3100_esp32/rm3100_esp32.ino` and upload.

Behavior:
- **Mode:** single-measurement (POLL) mode at 400 cycles, with a gain of 150 LSB/µT.
- **Rate:** 1–50 Hz (0 pauses), 10 Hz by default. The rate is saved to flash whenever it's changed.
- **Temperature:** Temperature and Humidity from the SHT31-D, once a second in their own packet, non-blocking so the Mag sample cadence is unaffected. Rate 0 pauses them too.
- **No SHT31:** everything else works as before. The firmware re-probes every 2 s, so plugging a sensor in or pulling it out needs no reboot, and the packets carry no values and a sensor-missing flag meanwhile.
- **Heater:** a diagnostic only. It marks every reading taken while it is on and switches itself off after 60 s, connected or not.
- **Advertising:** the board shows up as `RM3100-XXXX`. It streams on USB from boot, and on BLE once a client subscribes.
- **USB output:** binary frames only, so PuTTY will show garbage. Use the web app or `tools/rm3100.py` instead.

The wiring is listed at the top of the `.ino`: the RM3100 is unchanged from bring-up, and the SHT31-D shares SDA/SCL on GPIO21/22 at 3V3, address 0x44. The SHT31-D board supplies the bus pull-ups, so I2C stays at 100 kHz and the bus still works with the board removed.

## Web app

Hosted on GitHub Pages: open it in **Chrome on Android**, then tap **Connect → Bluetooth**. Add it to your home screen to use it like an app.

- **Live:** X, Y, Z and |B| readouts and plots, a rate selector, and Record or Stop.
- **Logs:** each recorded session is saved in the browser (IndexedDB, flushed every second). From there you can view it, **Share CSV** (to OneDrive, Dropbox, Drive or email through the Android share sheet), download it, or delete it. **Open CSV…** re-plots an exported file.
- **Device:** firmware version, REVID, self-test results, I2C errors, a self-test button and a counter reset.
- **Connect → Demo:** a simulated device, so you can try the app without hardware.

The screen stays awake while the app is connected. Android may pause Bluetooth for background tabs, so keep the app in the foreground while you're recording.

CSV columns: `host_time_iso, host_ms, device_ms, frame_count, x_uT, y_uT, z_uT, b_uT, flags`

### Run locally

```bash
python -m http.server 8000 --directory web
```

Web Bluetooth and Web Serial need `https://` or `localhost`.

## Python tool

```bash
pip install pyserial
python tools/rm3100.py COM4 --rate 10 --csv run.csv
python tools/rm3100.py --selftest
```

## Tests

```bash
node --test web/test/*.test.mjs
python tools/rm3100.py --selftest
```
