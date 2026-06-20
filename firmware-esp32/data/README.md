# LittleFS payload

This directory becomes the **LittleFS image** that's flashed to the ESP32-C3.
It must contain the **production-built** client bundle: `index.html`, hashed
JS/CSS, sprite atlases, audio sprites, and fonts.

## How to populate

From the repository root:

```sh
npm run build
```

The `build` script runs `vite build` and then copies `dist/*` into this
directory (see `package.json`).

## How to flash

```sh
pio run -t uploadfs
```

That sends the contents of `firmware-esp32/data/` to the `littlefs` partition
defined in `partitions.csv` (~2.5 MB usable). Any files committed under this
directory other than this README will be uploaded — keep it limited to the
vite output to avoid wasting space.

## Why this is separate from the firmware

The firmware image (`pio run -t upload`) and the asset image
(`pio run -t uploadfs`) live in different flash partitions and can be flashed
independently. Iterating on JS/sprites is fast: rebuild + uploadfs only.
