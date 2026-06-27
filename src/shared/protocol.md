# Bombman Wire Protocol

## Goal

8 concurrent players over WiFi, hosted by an ESP32-C3 (~400 KB SRAM) running a
C server. The simulation ticks at **30 Hz**. The wire format prioritizes
bytes-on-the-wire over readability: every field is hand-packed, there is no
JSON, no length prefixes beyond the per-array counts shown below, and inputs
are edge-triggered to keep the upstream channel near-silent.

## Transport

Plain **WebSocket binary frames** (one logical message per frame, no
fragmentation, no masking concerns once handshaken). The **first byte of every
frame is the opcode** (`uint8`). The remainder is opcode-specific payload.
**Endianness is little-endian** everywhere — it matches the ESP32 (Xtensa LX6
/ RISC-V) and Intel; JS clients must use `DataView` with the `littleEndian`
flag set to `true`.

Direction tags:
- **C2S** = client to server
- **S2C** = server to client

## Opcode table

The numeric values are mirrored in `src/shared/opcodes.js`.

### 0x01 HELLO (C2S)
```
[u8 op=0x01][u8 nameLen][nameLen bytes UTF-8 name][u8 color 0..7][u8 mode 0..3]
```
Sent once immediately after the WebSocket handshake. `mode` selects one of the
four entries in `modes.js`.

### 0x02 WELCOME (S2C)
```
[u8 op=0x02][u8 playerId][u8 tickHz][u8 mapW][u8 mapH][u16 seed]
```
Reply to HELLO. `seed` lets the client deterministically regenerate the
breakable-brick layout for first paint; the server remains authoritative.

### 0x03 INPUT (C2S, edge-triggered)
```
[u8 op=0x03][u8 bits]
```
Bit layout (LSB first):
```
bit 0 = up
bit 1 = down
bit 2 = left
bit 3 = right
bit 4 = bomb
bit 5 = action (kick / punch)
bit 6 = ready (LOBBY-only toggle; consumed by the server in PHASE_LOBBY
        and NOT mixed into gameplay input bits)
bit 7 reserved, must be 0
```
**INPUT is edge-triggered.** The server stores the last received bitmap per
player and continues to apply it every tick. **The client sends INPUT only
when the bitmap changes.** This is the "device-to-server on change event"
contract and is what keeps the uplink at a handful of bytes per second per
player.

### 0x04 STATE (S2C, every tick)
```
[u8 op=0x04]
[u16 tick]
[u8 nPlayers]
  per player: [u8 id][i16 x*16][i16 y*16][u8 flags][u8 hp]
[u8 nBombs]
  per bomb:   [i16 x*16][i16 y*16][u8 fuse][u8 power]
[u8 nPickups]
  per pickup: [u8 tx][u8 ty][u8 kind]
[u16 mapDirtyOffset][u16 mapDirtyLen][mapDirtyLen bytes RLE]
```
Positions are sent as signed 16-bit values pre-multiplied by 16 (sub-tile
precision without floats on the wire). `flags` packs alive/ghost/shielded/etc.

### 0x05 EVENT (S2C)
```
[u8 op=0x05][u8 kind][payload]
```
Kinds (numeric values, matches `server-c/src/game.h`):
- `BOMB_PLACED`  = 1 — `[u8 ownerId][u8 tx][u8 ty][u8 power]`
- `EXPLOSION`    = 2 — `[u8 tx][u8 ty][u8 power][u8 reachE][u8 reachW][u8 reachS][u8 reachN]`
  — `reach*` is the number of tiles past `(tx,ty)` where flame is placed in
  that direction (0 = no flame, 1 = one tile, … up to `power`). Walls block
  outright (no flame past them); bricks/rubble take the last flame tile and
  stop the arm. The client paints exactly these tiles — no local geometry.
- `KILL`         = 3 — `[u8 byId][u8 victimId]`
- `PICKUP_TAKEN` = 4 — `[u8 playerId][u8 tx][u8 ty][u8 kind]`
- `ROUND_END`    = 5 — `[u8 winnerId]`
- `MODE_CHANGE`  = 6 — `[u8 mode]`
- `PHASE_CHANGE` = 7 — `[u8 phase][u8 countdownSeconds]`
- `LOBBY_ROSTER` = 8 — `[u8 nPlayers][per player: u8 pid][u8 nameLen][nameLen UTF-8 name][u8 color][u8 flags]`
- `BRICK_BROKEN` = 9 — `[u8 tx][u8 ty]` — one per brick that just shattered
  in a blast (chains emit several in the same tick). Advisory: drives the
  brick-shatter particle effect; the actual tile change is in STATE.

`LOBBY_ROSTER` is emitted on every lobby-phase transition (join, leave, ready
toggle, bot add/remove, wins-target change) and is the source of truth for
the lobby UI: who is in the room, which colour they picked, whether they're
ready, and whether they're a bot. `flags` bitmask: bit 0 = ready, bit 1 =
is_bot, bits 2..3 = bot difficulty (0=weak, 1=med, 2=strong; meaningless for
humans). Skipped outside `PHASE_LOBBY` — during MATCH the roster is frozen
and clients keep their last snapshot.

`PHASE_CHANGE` is emitted on every server-side phase transition so the client
can render lobby / countdown / match / round-end / match-end UI without
inferring phase from STATE. Phase values: `0=LOBBY, 1=COUNTDOWN, 2=MATCH,
3=ROUND_END, 4=MATCH_END`. `countdownSeconds` is the whole-seconds remaining
on entering a held phase (3 on `COUNTDOWN` entry, ticking down 2, 1; 3 on
`ROUND_END`; 5 on `MATCH_END`; 0 for `MATCH` / `LOBBY`). The STATE packet
layout is unchanged — the phase is tracked client-side from PHASE_CHANGE
events only.

Events are advisory (for SFX, scoring overlays, kill feed); STATE remains the
source of truth.

### 0x06 CHAT (bidirectional)
```
[u8 op=0x06][u8 fromId][u8 emoteIdx]
```
**Emote indices only — no free text on the wire.** This saves RAM on the
ESP32 (no variable-length string buffers, no UTF-8 validator) and removes the
moderation problem entirely.

### 0x07 PING (C2S)
```
[u8 op=0x07][u8 nonce]
```

### 0x08 PONG (S2C)
```
[u8 op=0x08][u8 nonce]
```
The server echoes the same nonce. RTT is measured client-side.

### 0x09 LOBBY_CMD (C2S, LOBBY phase only)
```
[u8 op=0x09][u8 cmd][...payload]
```
Lobby-room configuration commands. Silently ignored when `g->phase != LOBBY`
so misbehaving clients can't perturb an in-progress match. Sub-commands:

- `0x01 ADD_BOT [u8 level]` — spawn one bot at the next free slot (level
  0=weak, 1=med, 2=strong). No-op if the room is at `MAX_PLAYERS`. Bots are
  pre-marked `ready=1` so they never gate the lobby on a human.
- `0x02 REMOVE_ALL_BOTS` — mark every bot slot `gone`; the slots stop
  appearing in `STATE` and `LOBBY_ROSTER` but pid numbering is preserved so
  reconnect is safe.
- `0x03 REMOVE_BOT [u8 pid]` — same as above but for one slot. No-op if
  `pid` is out of range, already gone, or not a bot.
- `0x04 SET_WINS_TARGET [u8 N]` — clamp to `1..9`. Overrides the mode
  default for the next match (and persists across rounds). `0` resets to
  the mode default.

Every successful command rebroadcasts `LOBBY_ROSTER`.

## STATE delta strategy

Every **30th tick** (i.e. once per second) the STATE packet carries a **full
snapshot**: `mapDirtyOffset = 0`, `mapDirtyLen` covering the entire tile
array, RLE-compressed. Between keyframes, the same packet layout is reused
but only the tiles that changed since the last STATE are RLE-encoded in the
trailing block (`mapDirtyOffset` is the first changed tile index,
`mapDirtyLen` is the encoded byte length). Players, bombs, and pickups are
always sent in full — there are at most 8, ~16, and ~16 of each, so deltaing
them costs more bytes than it saves.

## Bandwidth budget

Worst case: ~200 B/tick × 8 clients × 30 Hz ≈ **48 KB/s** aggregate, well
within the AsyncTCP / lwIP comfort zone on an ESP32-C3 with a single AP-mode
radio. Uplink is dominated by INPUT edges and PINGs, ≪ 100 B/s per client.
