# Bombman

A multiplayer Bomberman clone built for the browser.
Drop bombs, blast crates, outlive your friends across four modes.
Designed to run from a single C binary locally or an ESP32-C3 over Wi-Fi.

## Quick start

```sh
npm i && npm run serve-c &
npm run dev
```

## Modes

- Classic (3-5 players)
- Battle Royale
- Legacy
- Fun

## Stack

PixiJS v8 + Howler + raw WebSocket (socket.io-shaped client wrapper); C server for local test, ESP32-C3 firmware for hardware.

## License

Assets: CC0 sourced from [Kenney.nl](https://kenney.nl). Code license: TBD.
