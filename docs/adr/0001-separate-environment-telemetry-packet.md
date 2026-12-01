# Temperature travels in its own packet; the app repeats it into each CSV row

Temperature and Humidity from the SHT31 are sent as a separate `0x81` packet once a second. They are not added to the existing `0x80` Mag sample packet. This leaves the 19-byte Mag sample packet, and every program that already reads it, unchanged, and avoids resending the same slow-changing value up to 50 times a second. The protocol change is additive (version 1.1). Recordings still put the latest Temperature on every Mag sample row, blank once it is more than 3 s old. The app and Python tool do that merge themselves, so a single CSV can be charted for Thermal drift without the user combining two streams.

## Considered Options

- **Extend `0x80` with Temperature and Humidity.** Simplest for hosts, since every frame is self-contained. Rejected because it breaks existing `0x80` parsers and repeats a 1 Hz value at up to 50 Hz.
- **Record Temperature as separate rows or a separate file.** Avoids repeated values. Rejected because the user would have to merge the data before looking for Thermal drift.
