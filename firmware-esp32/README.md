# firmware-esp32 — Bombman C3

ESP32-C3 firmware that hosts a self-contained Bombman session: opens a soft-AP
called **Bombman**, serves the vite-built client over an HTTP captive portal,
and runs the authoritative 30 Hz game loop in a binary WebSocket.

## Layout

```
firmware-esp32/
├── platformio.ini      # board, partitions, lib_deps, shared C glue
├── partitions.csv      # nvs / otadata / app0 / littlefs
├── src/
│   ├── main.cpp        # setup()/loop(): AP, DNS, LittleFS, server, tick task
│   ├── Config.h        # AP_SSID, MAX_CLIENTS, TICK_MS, WS_PATH
│   ├── WebRoutes.{h,cpp}   # captive-portal probes + static asset serve
│   ├── WsHub.{h,cpp}       # AsyncWebSocket ↔ proto.h bridge
│   ├── Persistence.{h,cpp} # NVS: lastMode + highScore
│   ├── game_task.{h,cpp}   # FreeRTOS task driving bots + game_tick @ 30 Hz
│   └── (../server-c/src/{game,proto,modes,bot}.c via build_src_filter)
└── data/               # populated by `npm run build` → LittleFS image
```

The pure-C engine (`game.c`, `proto.c`, `modes.c`, `bot.c`) is **shared
verbatim** with `server-c/` via a `build_src_filter` glob in `platformio.ini`
— there's no copy. Edit the C in `server-c/src/` and both targets pick it up.

## Prerequisites

* PlatformIO CLI (`pip install platformio` or VS Code extension)
* The ESP32 platform is fetched automatically on first build
  (`espressif32@^6.9.0`)
* `npm` (Node 18+) for the client bundle

## Build & flash

```sh
npm run build               # bundles the client into firmware-esp32/data/
cd firmware-esp32
pio run -t uploadfs         # flashes LittleFS (the game UI)
pio run -t upload           # flashes the firmware
pio device monitor          # serial logs (115200 baud, native USB-CDC)
```

Then on a phone: connect to the **Bombman** WiFi network — the captive sheet
opens to the lobby. On a laptop, browse to `http://bombman.local/` or
`http://192.168.4.1/`.

## SRAM budget

ESP32-C3 has ~400 KB usable SRAM. Static budget:

| Consumer                                  | Approx     |
|-------------------------------------------|------------|
| `Game` struct (`sizeof(Game)`)            | ~3.2 KB    |
| 8 × AsyncWebSocket per-client buffers     | ~16 KB     |
| AsyncTCP + WiFi stack + lwIP              | ~40 KB     |
| LittleFS open-file cache                  | ~5 KB      |
| Game-tick task stack (`gameTick`)         | 8 KB       |
| Arduino main loop stack                   | 8 KB       |
| Misc (DNS responder, mDNS, NVS)           | ~5 KB      |
| **Total accounted**                       | **~85 KB** |

That leaves over 300 KB for AsyncTCP transient buffers and binaryAll() frame
queues — fits comfortably. Heap fragmentation is the only watch item; STATE
frames are ≤ `PROTO_STATE_MAX` (768 B) so individual allocations stay small.

## Network protocol

WebSocket at `ws://192.168.4.1/ws`, single binary opcode per frame:

* `OP_HELLO`  → client introduces itself, server replies `OP_WELCOME` with pid
* `OP_INPUT`  → 1 byte of input bits (UP/DOWN/LEFT/RIGHT/BOMB/ACTION)
* `OP_STATE`  → server → all, full delta-encoded snapshot at 30 Hz
* `OP_EVENT`  → server → all, edge events (bomb placed, explosion, kill, …)
* `OP_PING`/`OP_PONG`, `OP_CHAT` — see `../server-c/src/proto.h`

## Open risks / nice-to-haves

* **AsyncWebSocket frame cap**: `binaryAll()` allocates one
  `AsyncWebSocketMessageBuffer` per call; if a STATE snapshot ever exceeds
  the lwIP send-buffer headroom under 8 simultaneous clients the broadcast
  silently drops. `PROTO_STATE_MAX` is 768 B — well inside the comfort zone
  (lwIP default TCP_SND_BUF ≈ 5760 B per socket). Watch heap-free in the
  log if you raise the player cap.
* **No engine-side leave**: when a client disconnects we zero its input but
  the player slot is not freed in the engine. Add a `game_leave(pid)` if you
  start churning clients during a match.
* **Captive sheet UX**: probes redirect straight to the lobby (no
  "Connected → Continue" landing). On stubborn iOS versions the CNA may
  reload the page after validation; the lobby JS must tolerate a hard
  refresh (it already does — full state arrives in the first STATE frame).
* **Bot scheduling**: `bot_tick()` is called for every is_bot slot every tick
  inside the engine task. The BFS in `bot.c` is bounded (`MAP_W*MAP_H = 195`
  nodes) but if you raise `MAX_PLAYERS` past 8, profile this hot path.
