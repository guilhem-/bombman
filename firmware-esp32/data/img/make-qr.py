#!/usr/bin/env python3
"""Generate the static "join the game" QR codes as SVG.

The soft-AP has no Internet: QR codes can't be produced at runtime by a web
service — they're pre-rendered here and embedded on LittleFS. Two codes:

  * qr-wifi.svg — joins the open Wi-Fi "Bombman" (most phones connect to it
    automatically).
  * qr-app.svg  — opens the game UI on http://192.168.4.1/.

Re-run after any SSID or IP change (keep in sync with Config.h):

    pip install segno         # once
    ./make-qr.py
    pio run -t uploadfs       # from firmware-esp32/, to push to the device
"""
import os
import segno
from segno import helpers

# Keep in sync with src/Config.h (AP_SSID) and the soft-AP IP.
SSID = "Bombman"
URL  = "http://192.168.4.1/"

DARK  = "#0c0f14"   # near-black, matches the app background
LIGHT = "#ffffff"   # quiet white zone — best scan contrast

here = os.path.dirname(os.path.abspath(__file__))


def main():
    wifi = helpers.make_wifi(ssid=SSID, password=None, security=None)
    wifi.save(os.path.join(here, "qr-wifi.svg"), scale=8, border=2, dark=DARK, light=LIGHT)

    app = segno.make(URL, error="m")
    app.save(os.path.join(here, "qr-app.svg"), scale=8, border=2, dark=DARK, light=LIGHT)

    print("wrote qr-wifi.svg (SSID %r) and qr-app.svg (%s)" % (SSID, URL))


if __name__ == "__main__":
    main()
