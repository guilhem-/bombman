# Bombman — Gameplay Specification

This is the single source of truth for gameplay rules. The C engine
(`server-c/src/game.c`) and the JS client (`src/client/game/*`) are both
implementations of THIS document. If code disagrees with the spec, the
spec wins and the code is broken until fixed.

The wire format is documented separately in `protocol.md` — this file is
about WHAT the simulation does, not how bytes flow.

---

## 1. World

- **Grid**: 15 columns × 13 rows of tiles. Origin is top-left, +x right, +y down.
- **Tile**: 16 sub-tile units wide (sub-tile = "logical pixel"). Centre of
  tile (tx,ty) sits at `(tx*16 + 8, ty*16 + 8)`.
- **Tile kinds**:
  - `EMPTY (0)` — passable.
  - `WALL  (1)` — solid, indestructible. Forms the outer border and an
    alternating-pillar grid on `(even,even)` interior tiles.
  - `BRICK (2)` — solid, destroyable. Sprinkled ~50% on remaining tiles,
    cleared from spawn corners + one orthogonal neighbour each.
  - `RUBBLE (3)` — solid, indestructible. Reserved; not produced by the
    classic ruleset. Battle Royale shrink turns outer tiles into RUBBLE.
- **Tick rate**: 30 Hz fixed. All durations expressed in ticks; convert by
  `seconds * 30`.

## 2. Players

- Up to 8 concurrent slots. Each slot has stable `pid 0..7`.
- **Spawn corners**: `(1,1) (13,11) (1,11) (13,1) (7,1) (1,7) (13,7) (7,11)`.
- `hp = 1`. No regen.
- **Hitbox**: AABB ±7 sub-tile units around `(x16, y16)`. A 14-wide hitbox
  inside a 16-wide tile lets the player just fit through any 1-tile gap.
- **Starting loadout (per spawn / round reset)**:
  - `power = 1` (small bomb — single-tile flame each direction).
  - `bombs_max = 1` simultaneous bomb.
  - `speed = 2` sub-tile units / tick.
- **Corridor snap**: when a held direction is blocked by a tile the player
  is only marginally overlapping (off-centre by ≤ HALF on the perpendicular
  axis), the engine nudges them 1 sub-unit onto the cross-axis grid each
  tick so they slip into the corridor instead of getting stuck on a corner.
  This is the classic Bomberman "you don't have to be pixel-perfect" feel.
- **Facing**: 0=right 1=left 2=down 3=up — last non-zero movement updates it.
- **Death**: when blast lands on the player's tile. PF_ALIVE clears, hp=0,
  `EVT_KILL` is emitted. A dead player still occupies their pid; they do
  not respawn within a round.

## 3. Input

Edge-triggered 7-bit field carried in `OP_INPUT`:

| Bit | Name   | Meaning                                    |
|-----|--------|--------------------------------------------|
| 0   | UP     | Held: y velocity −1 unit/tick step         |
| 1   | DOWN   | Held: y velocity +1                        |
| 2   | LEFT   | Held: x velocity −1                        |
| 3   | RIGHT  | Held: x velocity +1                        |
| 4   | BOMB   | Rising edge → place bomb at current tile   |
| 5   | ACTION | Rising edge → use special (kick / punch)   |
| 6   | READY  | LOBBY-only toggle, ignored elsewhere       |

The client SHOULD only send when bits change ("edge-triggered"). Server
treats any non-edge resend as idempotent.

Movement: per tick the player attempts `(dx, dy) * speed` sub-tile units.
X and Y are resolved independently so corner-sliding works. Movement is
blocked by WALL / BRICK / RUBBLE / other bombs (except the bomb the player
is currently standing on).

## 4. Bombs

- **Fuse**: 90 ticks = **3 seconds**. Long enough to escape a power-2
  blast on foot at the default speed.
- **Placement**: `BOMB` edge → place a bomb at the player's current tile,
  iff `bombs_active < bombs_max` AND the tile is EMPTY AND no other bomb
  there.
- **Owner**: bomb remembers the placing pid; when it explodes the slot
  refunds to that pid (so the player can place again).
- **Solid**: bombs block movement for everyone, including the placer once
  they step off. The placer can stand on their fresh bomb (special-case
  in collision).
- **Chain reactions**: a blast that touches another bomb sets that bomb's
  fuse to 1 — it detonates next tick. Cascades naturally.

## 5. Explosions

The blast is a **plus-sign**: the centre tile + up to `power` tiles in
each of the four cardinal directions.

For each direction d, walk r = 1..power:

```
tile = grid[ty + dy*r, tx + dx*r]
if tile == WALL or RUBBLE:   stop (no flame on this tile)
draw flame on tile
if tile == BRICK:            turn to EMPTY, drop pickup roll, stop
if a player is on this tile: kill them (unless SHIELD consumes the hit)
if a bomb is on this tile:   set its fuse to 1 (chain)
if a pickup is on this tile: destroy it
```

**Invariants** (tested in `09-bots-and-ready` style):
- A single bomb destroys **at most ONE** BRICK per direction.
- A single bomb destroys **at most 4** BRICKs total (one per direction).
- Flame never passes a WALL or RUBBLE.
- Flame never appears past a BRICK in the same direction.

**Pickup drop**: on each destroyed BRICK, roll once: 30% chance to drop a
pickup. The pickup kind is chosen from the mode's pickup mask via
`modes_pick_kind()`. PK_NONE = no drop. Cap: `MAX_PICKUPS` global
ceiling.

## 6. Pickups

A pickup sits on a tile until a live player walks over it. Pickup applies
on contact, fires `EVT_PICKUP_TAKEN`, the pickup is removed. Flames
destroy pickups.

| Kind        | Effect                                             | Modes |
|-------------|----------------------------------------------------|-------|
| FIRE        | power += 1 (cap 8)                                 | all   |
| BOMB        | bombs_max += 1 (cap 8)                             | all   |
| SPEED       | speed += 1 (cap 6)                                 | all   |
| KICK        | PF_KICK — walking into own bomb kicks it forward   | all   |
| PUNCH       | PF_PUNCH — ACTION launches adjacent bomb 3 tiles   | FUN   |
| GHOST       | PF_GHOST 5 s — pass through bricks (NOT walls)     | FUN   |
| SHIELD      | PF_SHIELD — absorbs the next blast hit             | FUN   |
| LINE_BOMB   | PF_LINE_BOMB — placing also drops bombs in a row   | FUN   |
| DASH        | PF_DASH one-shot — ACTION teleports 1 tile forward | FUN   |

**Classic / Battle Royale / Legacy** modes drop ONLY FIRE / BOMB / SPEED /
KICK. **FUN** mode adds the rest. Keeping classic clean is a deliberate
design choice — too many wild pickups make rounds chaotic.

## 7. Phases & Rounds

Phase enum: `LOBBY(0) → COUNTDOWN(1) → PLAYING(2) → ROUND_END(3) → MATCH_END(4)`.

```
LOBBY    : roster, ready toggles. Transition when ≥ 1 human is connected
           AND every non-gone human has ready=1 AND total active slots ≥ 2.
           Bots are pre-ready, so a single human + ≥ 1 bot triggers the
           start. A lone human cannot start — the server refuses and the
           client UI shows "Add at least one bot" and disables the READY
           button (you can't win or lose alone). → COUNTDOWN
COUNTDOWN: 45 ticks (1.5 s) freeze. Server broadcasts EVT_PHASE_CHANGE
           each remaining whole-second tick. → start_new_round → PLAYING
PLAYING  : full simulation. Last-player-standing detection runs every
           tick — when ≤ 1 non-gone player is PF_ALIVE among ≥ 2 active
           slots, the round ends.
ROUND_END: 90 ticks hold. Winner's wins ladder ticks +1. If wins ≥
           target_wins for that pid → MATCH_END, else → COUNTDOWN of
           the next round.
MATCH_END: 150 ticks (5 s) victory hold, then wins ladder wiped and all
           humans cleared to ready=0 → LOBBY (rematch requires re-ready).
```

**Target wins** per mode (overridable via LOBBY_CMD SET_WINS_TARGET 1..9):
- CLASSIC          : 3 (best of 5)
- BATTLE_ROYALE    : 5 (best of 9)
- LEGACY           : 3
- FUN              : 3

## 8. Modes

- **CLASSIC**: vanilla. No ring, no extra pickups.
- **BATTLE_ROYALE**: at tick 600 (20 s into round), an inward ring shrink
  begins. Every 120 ticks (4 s) one extra outer layer turns into RUBBLE
  killing whoever stands there. Shrink stops when the playable area is
  3×3 around the centre.
- **LEGACY**: classic ruleset only — no SPEED, no KICK pickup, fuse 3 s,
  bomb cap caps at 2. (Period feel — small set, hard.)
- **FUN**: all pickups eligible. Mega-burst odds inflated, drop chance
  bumped to 40%.

## 9. Bots

- 3 difficulty tiers plus a "random" preference:
  - `0 = Stupid` — random walk, ~3 %/tick chance to drop a bomb with NO
    escape check. Will sometimes suicide. Feels like a real opponent
    that's just dumb — not a punching bag.
  - `1 = Average` — BFS to the nearest tile adjacent to a brick, drops a
    bomb only when an escape path exists.
  - `2 = Expert` — BFS to the nearest reachable enemy, bombs on
    line-of-fire opportunities + brick adjacency, escape verified.
  - `3 = Random` — preference only. The server resolves it to a fresh
    `0..2` at the start of EVERY round, so the bot's personality flips
    between rounds. Stored as `bot_diff_pref`; the effective level lives
    in `bot_diff` and is re-rolled in `start_new_round`.
- LOBBY_ROSTER carries `bot_diff_pref` (so the UI keeps showing "random"
  for those bots even after the dice rolls), NOT the resolved level.
- Bots run server-side; they consume the same input bitfield as humans.
- Bots are pre-marked `ready=1` so the lobby never gates on them.
- Levels 1 and 2 only place a bomb when `can_escape_after_bomb()` proves a
  safe retreat exists. Level 0 skips the proof on purpose.

## 10. Win Conditions

- **Round winner**: the last `PF_ALIVE` player when ≥ 2 active slots
  remain. If 0 alive (mutual kill), winner = 0xFF (draw), no wins delta.
- **Match winner**: first pid to reach the target wins.
- **Forfeit**: a player who disconnects in PLAYING stays as a corpse on
  the map; they don't count toward "still alive". A disconnect in LOBBY
  evicts the slot.

## 11. Invariants (testable)

1. After any `EVT_EXPLOSION`, the tiles list contains 0 newly-emptied
   tiles past the first WALL or RUBBLE in each direction.
2. After any `EVT_EXPLOSION`, at most one BRICK per direction (max 4
   total) transitioned to EMPTY.
3. `bombs_active <= bombs_max` for every player every tick.
4. After every tile mutation, `EVT_EXPLOSION` (one per detonation) and
   the next STATE frame agree on the post-blast map.
5. The phase machine never skips a phase. Every transition fires
   exactly one `EVT_PHASE_CHANGE`.
6. Bot levels 1 and 2 never decide to place a bomb without a verifiable
   escape path. Level 0 (Stupid) is allowed to.
7. The LOBBY → COUNTDOWN gate requires at least 2 non-gone active slots
   (humans + bots). A lone player never starts a round.

---

End of spec. Code that contradicts this file is a bug.
