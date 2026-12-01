# RM3100 BLE magnetometer

A handheld magnetometer: an RM3100 sensor on an ESP32 that streams readings to a phone or PC app for live viewing and recording.

## Language

**Mag sample**:
One three-axis magnetic field reading from the RM3100, in µT.
_Avoid_: mag frame, reading, measurement

**Temperature**:
The general air temperature around the sensor board, in °C, recorded as background context for the Mag samples. Approximate, not the RM3100's own temperature. The only environmental value shown to the user.
_Avoid_: temp, ambient data, climate

**Humidity**:
Relative humidity at the sensor board, in %. Recorded in logs but never shown to the user.
_Avoid_: RH data, moisture

**Thermal drift**:
A change in Mag samples that tracks a change in Temperature. Something to look for in recordings, never something the device corrects.
_Avoid_: temperature compensation, shift, offset

**Telemetry**:
Everything the device streams on its own without being asked: Mag samples, Temperature and Humidity.
_Avoid_: data, stream
