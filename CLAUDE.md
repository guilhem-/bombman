# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```sh
npm i                       # install JS deps (pixi.js, howler, vite, ws)
scripts/devserver.sh start  # ALWAYS use this to run the C server (see below)
npm run dev                 # vite dev server on :5173, proxies /ws → :8080
npm run build               # vite build → dist/, then mirrored into firmware-esp32/data/
npm test                    # run test/cases/*.mjs against a freshly-spawned C server
make -C server-c tests      # C-only unit tests (server-c/tests/test_bot.c)
make -C server-c clean all  # rebuild the server binary by itself
```

### scripts/devserver.sh — the only sanctioned way to run the dev server

The user keeps a browser open against the live server while iterating, so
the dev C server must always be running and on :8080 (where vite's `/ws`
proxy points). Spawning ad-hoc `bombman-server &` processes is forbidden
— stale processes pile up, the port gets contended, and the user's tab
sees random disconnects. Use this script for every server interaction:

```sh
scripts/devserver.sh start     # idempotent; build + start if not running
scripts/devserver.sh restart   # use this after EVERY C engine change
scripts/devserver.sh status    # is anything running?
scripts/devserver.sh stop      # kill it
scripts/devserver.sh tail      # stream the log
```

State lives at `/tmp/bombman-server.{pid,log}`. `restart` reclaims port
8080 even if the pidfile is stale (kills any stray `bombman-server` it
finds listening there) and re-runs `make` if any C source is newer than
the binary, so it's safe to call after every C edit.

Run a single integration test: `node -e "import('./test/cases/04-bomb-and-explosion.mjs').then(m => m.run())"`.

ESP32 build (firmware-esp32/): `npm run build` first to populate `data/`, then `pio run -t uploadfs && pio run -t upload` from `firmware-esp32/`. PlatformIO pulls the C engine sources from `server-c/src/` via `build_src_filter` — there is no copy, edit the C in one place.

## Architecture

### The C engine is shared verbatim across three targets

`server-c/src/{game,bot,modes,proto}.c` is the entire authoritative simulation. It is consumed by:

- **`server-c/`** — a Linux epoll/timerfd server (`main.c` + `net.c` + `ws.c`) used for local dev. Listens on TCP, speaks raw WebSocket, runs the 30 Hz tick on a `timerfd`.
- **`firmware-esp32/`** — an ESP32-C3 PlatformIO target that wraps the same `.c` files in an AsyncWebSocket + AsyncTCP host. SRAM-constrained (~400 KB total).
- **`test/`** — the Node test harness spawns the `server-c` binary fresh per test (`test/lib/server-spawn.mjs`) and drives it with a `ws`-based `FakeClient`.

If you change game rules, change them in `server-c/src/` and all three targets pick it up. The JS client never simulates — it decodes STATE and renders.

### Wire-format authority

`src/shared/protocol.md` describes the on-wire bytes; `src/shared/SPEC.md` describes the rules the C engine simulates. Authoritative numeric constants live in the source: `server-c/src/game.h` (TICK_HZ, MAP_W, MAP_H, TILE, BOMB_FUSE_TICKS, opcodes, flags) and `src/shared/state.js` / `src/shared/opcodes.js` mirror them on the JS side. **All three must agree** — if you bump a constant in `game.h`, update the mirror in `state.js` (and any doc claim) in the same change.

Wire format: binary WebSocket frames, byte 0 = opcode, little-endian for everything multi-byte. INPUT is **edge-triggered** — the server stores the last bitmap per player; the client only sends on change. STATE is the source of truth, EVENT is advisory (SFX, kill feed). Every 30th STATE is a keyframe (`mapDirtyOffset=0`); between keyframes only RLE-encoded dirty-tile ranges are sent.

### Player slot lifecycle

Slots are **never compacted**. When a human disconnects in LOBBY or a bot is removed, the slot is marked `gone` (see `Player.gone` in `server-c/src/game.h`) and skipped by `game_tick`, `proto_state`, and the lobby roster — but the pid stays stable so a reconnect can rebind to it. Reconnect identity is `(name, color)`; the `Sock` client in `src/client/net/socket.js` caches HELLO in localStorage and re-emits it on every reconnected open.

### Client layout (Vite, root = `src/client/`)

- Two HTML entry points: `index.html` (player join — phone) and `host.html` (spectator/big-screen with QR invite modal). Both share `styles.css`, `net/`, `game/`, `ui/`, and the shared protocol code.
- `game/scene.js` boots the PixiJS v8 stage; `game/world.js` mirrors blast geometry from the server (must stay in sync with `blast_tile` in `game.c`); `game/atlas.js` loads Kenney sprite atlases.
- `ui/` is plain DOM (lobby, ready button, HUD, MVP card, controls, transitions). `ui/ready.js` enforces the alone-player gate visually — the server gate (`active >= 2`) is the real enforcement.
- `net/socket.js` is a socket.io-shaped wrapper around a raw WebSocket. `emit(opcode, ...bytes)` / `on(opcode, cb)`. Backoff reconnect, HELLO replay, queued frames while disconnected.
- `audio.js` / `audio_synth.js` use Howler with a first-touch unlock for iOS. Per-mode music swaps on PHASE_CHANGE.

### Bots

`server-c/src/bot.c` runs entirely inside the engine — `bot_tick(g, pid)` writes `Player.input_bits` exactly like a network INPUT frame would, so the rest of the engine doesn't distinguish bots from humans. Effective difficulty (`bot_diff`) is 0..2; the **preference** (`bot_diff_pref`) is 0..3 where 3 = "random per round" — `bot_resolve_diff` re-rolls each round. Tiers 1 and 2 must never bomb without a verified escape (`can_escape_after_bomb`); tier 0 deliberately may.

### Phase machine

`LOBBY → COUNTDOWN → PLAYING → ROUND_END → (back to COUNTDOWN | MATCH_END)`. The LOBBY → COUNTDOWN gate requires (a) ≥1 human, (b) every human READY, **and** (c) `active >= 2` non-`gone` slots. The client tracks phase only via the `PHASE_CHANGE` event — never infers it from STATE.

## Conventions

- ES modules (`"type": "module"`); no TypeScript, no bundler other than Vite.
- The C server is hand-written, zero-deps, single-threaded epoll. WebSocket SHA-1 is inlined; don't pull in OpenSSL.
- Positions on the wire are signed 16-bit **sub-tile units** (`TILE=16` per tile). Divide by 16 for tile space on the JS side.
- When adding an opcode or event kind, edit `server-c/src/game.h` + `src/shared/opcodes.js` + `src/shared/protocol.md` in one go.
