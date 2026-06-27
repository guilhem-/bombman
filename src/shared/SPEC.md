# Bombman Game Spec

Companion to `protocol.md`. That doc describes what travels on the wire;
this one describes the rules the server simulates and the client mirrors.
Constants quoted here are the authoritative values — when this doc and a
source file disagree, the source file is the truth and this doc is stale.

## 1. Map & tick

- Arena is `MAP_W × MAP_H` = **15 × 13** tiles (`src/shared/state.js`,
  `server-c/src/game.h`). Simulation runs at **30 Hz** (`TICK_HZ`).
- Tile kinds: `EMPTY=0, WALL=1, BRICK=2, RUBBLE=3`. Walls form the fixed
  odd-coordinate lattice; bricks are scattered into the remaining empty
  cells deterministically from the `seed` carried in WELCOME so every
  client paints the same first frame even before the first STATE arrives.
- Positions are integer **sub-tile units** with `TILE=16` per tile,
  letting the engine simulate motion without floats.

## 2. Players

### Starting loadout

Set in `game_join` (`server-c/src/game.c:136`) and reapplied on every
`start_new_round` / `start_new_match`:

| field | value | note |
|---|---|---|
| `hp` | 1 | one hit kills |
| `bombs_max` | 1 | how many can be live at once |
| `power` | **1** | small blast on spawn — pick up FIRE to grow |
| `speed` | 2 | sub-tile units per tick |

The `power=1` start is intentional: previously it was 2, which let a
spawn-camped player kill neighbours in the first second. With 1, the
first 5–10 s of a round are spent breaking bricks and grabbing FIRE.

### Movement

`try_move` (`server-c/src/game.c`) calls `rect_clear` with the player's
**pre-move AABB** (`cur_x16, cur_y16`) — not just the centre tile. Any
bomb whose tile overlaps that AABB is treated as walkable, which is what
lets a player roll off a freshly placed bomb without snagging the instant
their centre crosses the tile boundary. The half-extent (`HALF=7`) is one
unit shy of `TILE/2=8` so the AABB doesn't quite touch the wall on a
perfectly centred tile.

### Corridor snap

When a held direction is blocked and the player is offset from the
cross-axis tile centre by `≤ HALF` sub-units, `corridor_snap`
(`server-c/src/game.c`) nudges 1 unit per tick toward that centre and
re-tests. This is the classic Bomberman "corner-cut" — players can turn
into a corridor without first stopping to align pixel-perfectly. Bricks
themselves never move; only the player drifts.

## 3. Bombs

- `BOMB_FUSE_TICKS = 90` (3 s @ 30 Hz). Defined in
  `server-c/src/game.h` and mirrored in `src/shared/state.js`. Wider
  fuse than the original 60 ticks (2 s) because the new `power=1` start
  was leaving players no time to escape their own first bomb on a
  laggy connection.
- Blast geometry: cross from the bomb tile, reaching up to `power`
  tiles per arm. `WALL` blocks the flame outright (no flame tile past
  it). `BRICK` / `RUBBLE` burns once and then stops the arm — exactly
  one brick per arm per blast. The server enforces this in
  `blast_tile`; the client mirrors it in
  `src/client/game/world.js:addExplosion` so the visuals match.
- Kick / punch: walking into a bomb when `PF_KICK` is set sets the
  bomb's `vx` or `vy` to ±4 sub-units / tick (one quarter tile / tick).
  Punched bombs additionally carry `hops_left` so they don't slide
  forever.

## 4. Pickups

Kinds (`PICKUP` in `src/shared/state.js`, `PK_*` in
`server-c/src/game.h`): `FIRE, BOMB, SPEED, KICK, PUNCH, GHOST, SHIELD,
LINE_BOMB, DASH`. Which kinds drop in a given mode is gated by the
`pickup_mask` on `ModeCfg` (`server-c/src/modes.h`):

- `PM_CLASSIC = FIRE | BOMB | SPEED | KICK`
- `PM_LEGACY  = FIRE | BOMB` — the 1985 ruleset, intentionally bare
- `PM_ALL     = everything`

`modes_pick_kind` reservoir-samples one set bit so every enabled kind
has equal weight regardless of bitmask density.

## 5. Phases & rounds

State machine:
```
LOBBY ──▶ COUNTDOWN ──▶ PLAYING ──▶ ROUND_END ─┐
  ▲                                             │
  │       (next round, wins<target)             │
  ├─────────────────────────────────────────────┘
  │
  │       (wins==target)
  └────────────── MATCH_END
```

Wire values mirror `protocol.md`: `0=LOBBY, 1=COUNTDOWN, 2=PLAYING,
3=ROUND_END, 4=MATCH_END`.

### LOBBY → COUNTDOWN gate

The transition fires when **all three** hold (`game_tick` LOBBY branch,
`server-c/src/game.c`):

1. At least one human is connected (`humans >= 1`).
2. Every connected human has toggled READY (`humans_ready == humans`).
3. **At least 2 non-`gone` active slots exist** (`active >= 2`).

Clause 3 is the alone-player guard: a single human with no bots can
never win or lose, so the server refuses to start an unresolvable round
rather than stranding the player on the lobby screen.

### COUNTDOWN length

`match_end_timer = (TICK_HZ * 3) / 2 = 45 ticks` — **1.5 s**. The
`PHASE_CHANGE` payload reports `2` whole seconds remaining on entry
(the client renders "2, 1, GO"). The previous 3-second hold felt
sluggish on a mobile screen where players just want the round to start.

### ROUND_END / MATCH_END

`round_end_timer` holds the post-kill camera for ~3 s; `match_end_timer`
holds the final-screen for ~5 s. `game_target_wins` reads
`wins_target_override` first (LOBBY_CMD SET_WINS_TARGET, 1..9), falling
back to `MODE_CFG[mode].target_wins`.

## 6. Bots

### Tiers (effective `bot_diff`)

| value | name | behaviour |
|---|---|---|
| 0 | Stupid | random walk; ~3 %/tick chance to drop a bomb **with no escape check** — will sometimes suicide |
| 1 | Average | BFS goal pursuit; bombs only when adjacent to a brick AND a safe retreat exists |
| 2 | Expert | same as Average plus line-of-sight enemy bombing |
| 3 | Elite | same as Expert plus trap-bombing: drops a bomb whenever an enemy is BFS-reachable within `power+1` tiles, regardless of line of sight — the bomb breaks the intervening brick AND threatens the enemy's retreat |

The escape check (Average / Expert / Elite) calls
`build_danger_map_with_hypothetical` and `can_escape_after_bomb` in
`server-c/src/bot.c` — a BFS over the danger map that includes the
bomb the bot is about to place. If no safe tile is reachable inside
the fuse window, the bomb is not dropped. Stupid skips that check
entirely; that's the point — it feels like a real but reckless
opponent, not a punching bag.

### Anti-freeze watchdog

Each bot tracks how many ticks it has been on the same tile
(`Player.bot_idle_ticks`). At `TICK_HZ * 3 / 2` = 45 ticks (1.5 s) the
reaction-latency cache is bypassed and, if the freshly-computed input
contains no movement bit, a random walkable neighbour direction is
forced. Keeps mutually-blocked / corner-stuck bots from looking dead.

### Random as a preference, not a tier

`bot_diff_pref` (preference) and `bot_diff` (effective level) are
separate fields on `Player` (`server-c/src/game.h`).

- `bot_diff_pref ∈ {0, 1, 2, 3, 4}` — 4 = "random". Stored at
  `bot_init` time and **preserved across rounds**.
- `bot_diff ∈ {0, 1, 2, 3}` — resolved by `bot_resolve_diff(pref)` in
  `server-c/src/bot.c`. For pref 0..3 the value is identity; for pref
  4 it samples uniformly from {0..3} using the bot RNG.
  `start_new_round` (`server-c/src/game.c`) re-resolves `bot_diff`
  from the stored preference on every round, so a "random" bot can
  flip personality between rounds.

### CLI / wire

- `server-c/src/main.c` `-d` flag now accepts **0..4** (was 0..3).
- LOBBY_ROSTER `flags` bits 2..4 carry `bot_diff_pref` (3 bits, 0..7),
  **not** the resolved level — so a "random" slot keeps showing as
  `random` in the client roster across rounds. The client `DIFF_LABEL`
  in `src/client/ui/roster.js` therefore has five entries:
  `['stupid', 'avg', 'expert', 'elite', 'random']`.

## 7. UI: alone-player gate

`src/client/ui/ready.js`:

- When `lastRoster.length <= 1`, the READY button gets `disabled +
  .ready-disabled` (greyed) and `waitMsg` shows the amber pulsing
  warning `"Add at least one bot — you can't play alone"`. CSS lives
  in `src/client/styles.css` (`.ready-wait-warn`, `.ready-disabled`).
- Clicking the button while alone calls `flashLonely()` to re-trigger
  the pulse animation without toggling — the click is consumed so the
  player never sends a doomed READY edge.
- The bot-difficulty dropdown in `src/client/ui/lobby.js` has four
  options: `Stupid`, `Average`, `Expert`, `Random`. Default selection
  is `Average` (value 1).

This is purely advisory — the server gate in §5 is the real
enforcement. The client UX is there so the player understands *why*
nothing happens when alone.

## 8. Modes

`server-c/src/modes.c` `MODE_CFG[4]`:

| id | name | wins | shrink | pickup_mask | flags |
|---|---|---|---|---|---|
| 0 | CLASSIC | 3 | — | CLASSIC | — |
| 1 | BATTLE_ROYALE | 5 | start=600t, step=120t | CLASSIC | friendly_fire |
| 2 | LEGACY | 3 | — | LEGACY | sudden_death |
| 3 | FUN | 5 | — | ALL | friendly_fire, wild_pickups |

Battle royale notes: `shrink_start_tick = 600` (20 s) and
`pickup_mask = PM_CLASSIC`. The 20-second grace is intentionally
short — the ring closing is what the mode is *about*, so the grace
window only exists to let players grab two or three bricks. PM_CLASSIC
keeps the toolkit tight; the chaos comes from the ring, not from a
pile of GHOST / SHIELD pickups.

Legacy keeps the original Bomberman feel: no SPEED, no KICK, no
PUNCH, no GHOST. Sudden death drops walls inward from the edges every
30 ticks once the round passes 90 s (`apply_sudden_death`).

## 9. Invariants

Reference list — every claim here is enforced by the code today; treat
a violation as a bug.

1. STATE is the source of truth; EVENT is advisory. The server never
   relies on the client having received a particular EVENT.
2. Positions on the wire are signed 16-bit sub-tile units; clients
   divide by 16 for tile space.
3. INPUT is edge-triggered. The server stores the last bitmap and
   re-applies it every tick until a new edge arrives.
4. Bot-bots and bot-humans share the same `Player` slot. The only
   difference is that `bot_tick()` writes `input_bits` instead of a
   network INPUT frame.
5. `gone` slots are never compacted. Pids stay stable on the wire so a
   reconnect can address the same slot.
6. Bot tiers 1 and 2 **never** bomb without a verified escape path.
   Tier 0 may.
7. `LOBBY → COUNTDOWN` requires `active >= 2` non-`gone` slots. A lone
   human cannot start a round.
