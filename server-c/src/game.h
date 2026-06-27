#ifndef BOMBMAN_GAME_H
#define BOMBMAN_GAME_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Mirrors src/shared/state.js. */
#define TICK_HZ          30
#define MAP_W            15
#define MAP_H            13
#define TILE             16
#define MAX_PLAYERS      8
#define MAX_BOMBS        32
#define MAX_PICKUPS      64
#define BOMB_FUSE_TICKS  90  /* 3 seconds at 30 Hz — long enough to escape a wide blast */

/* TILE_KIND */
#define TK_EMPTY  0
#define TK_WALL   1
#define TK_BRICK  2
#define TK_RUBBLE 3

/* PICKUP */
#define PK_NONE      0
#define PK_FIRE      1
#define PK_BOMB      2
#define PK_SPEED     3
#define PK_KICK      4
#define PK_PUNCH     5
#define PK_GHOST     6
#define PK_SHIELD    7
#define PK_LINE_BOMB 8
#define PK_DASH      9

/* MODE */
#define MODE_CLASSIC       0
#define MODE_BATTLE_ROYALE 1
#define MODE_LEGACY        2
#define MODE_FUN           3

/* Phase. Wire values are shared with the client via the PHASE_CHANGE event
 * (EVT_PHASE_CHANGE = kind 7). PHASE_COUNTDOWN is the new pre-match hold
 * during which a 3..2..1 number is shown but no movement is simulated. */
#define PHASE_LOBBY      0
#define PHASE_COUNTDOWN  1
#define PHASE_PLAYING    2
#define PHASE_ROUND_END  3
#define PHASE_MATCH_END  4

/* Player flags */
#define PF_ALIVE     0x01
#define PF_GHOST     0x02
#define PF_SHIELD    0x04
#define PF_KICK      0x08
#define PF_PUNCH     0x10
#define PF_LINE_BOMB 0x20
#define PF_DASH      0x40

/* Input bits */
#define IN_UP     0x01
#define IN_DOWN   0x02
#define IN_LEFT   0x04
#define IN_RIGHT  0x08
#define IN_BOMB   0x10
#define IN_ACTION 0x20
/* bit 6 = ready toggle, only meaningful in PHASE_LOBBY (consumed there,
 * NOT forwarded into gameplay input_bits). bit 7 still reserved. */
#define IN_READY  0x40

typedef struct {
    uint8_t id;
    int16_t x16, y16;     /* sub-tile units (1/16 tile) */
    uint8_t flags;
    uint8_t hp;
    uint8_t input_bits;
    uint8_t color;
    uint8_t bombs_max;
    uint8_t bombs_active;
    uint8_t power;
    uint8_t speed;        /* sub-tile units / tick */
    char    name[16];
    /* Lobby ready flag — set via INPUT bit 6 while phase==LOBBY. Humans
     * default to 0 on join; bots get 1 immediately so they don't gate. */
    uint8_t ready;
    /* Bot fields — irrelevant to humans but shared so the engine doesn't care
     * who is at the keyboard. */
    uint8_t is_bot;
    uint8_t bot_diff;       /* effective 0=stupid 1=avg 2=expert 3=elite (resolved) */
    uint8_t bot_diff_pref;  /* preference 0..3 OR 4=random (re-rolled per round) */
    uint8_t bot_cooldown;   /* ticks remaining on cached input (reaction delay) */
    uint8_t bot_cached_in;  /* cached input bits while cooldown ticks down */
    /* Anti-freeze watchdog: bots occasionally stand still indefinitely
     * (mutually-blocked BFS, no escape after a bomb, all enemies cut off
     * behind walls). We track how long the bot has been on the same tile
     * and, at the 1.5 s mark, inject a fallback move so the bot never feels
     * dead-frozen to the player. */
    uint16_t bot_last_tile_idx;  /* (ty*MAP_W + tx) at last bot_tick observation */
    uint8_t  bot_idle_ticks;     /* ticks elapsed without changing tile (caps at 255) */
    /* "Gone" slot: set when a bot is removed or a human disconnects in LOBBY.
     * Gone players are skipped by game_tick(), proto_state, the lobby roster,
     * and the ready-gate. The slot is NOT compacted so pids stay stable on
     * the wire. */
    uint8_t gone;
    /* Ability state. Booleans live in `flags` (PF_*); these are durations
     * and cooldowns. ghost_ticks counts down to 0; shield is consumed on
     * first lethal hit; dash_cooldown gates the action button. */
    uint8_t prev_input;     /* last tick's input — for edge-triggered action */
    uint16_t ghost_ticks;
    uint8_t  dash_cooldown;
    uint8_t  facing;        /* 0=R 1=L 2=D 3=U; latched from last move */
} Player;

typedef struct {
    int16_t x16, y16;
    uint8_t owner;
    uint8_t fuse;
    uint8_t power;
    /* Sliding bomb velocity (sub-tile units / tick) from a kick or punch.
     * 0 == at rest. Direction is encoded in vx,vy independently so a punched
     * bomb can travel diagonally if a future feature demands it. */
    int8_t  vx;
    int8_t  vy;
    uint8_t hops_left;   /* punched bombs: remaining tile-hops before resting */
} Bomb;

typedef struct {
    uint8_t tx, ty, kind;
} Pickup;

/* Per-tick event queue, drained by main loop after game_tick(). */
#define EVT_BOMB_PLACED   1
#define EVT_EXPLOSION     2
#define EVT_KILL          3
#define EVT_PICKUP_TAKEN  4
#define EVT_ROUND_END     5
#define EVT_MODE_CHANGE   6
#define EVT_PHASE_CHANGE  7
#define EVT_LOBBY_ROSTER  8
#define EVT_BRICK_BROKEN  9   /* per-brick destruction so the client can animate */

typedef struct {
    uint8_t kind;
    /* Generic payload bytes. EVT_EXPLOSION uses all seven (tx, ty, power,
     * reach-east, reach-west, reach-south, reach-north) so the client paints
     * the exact tiles the server flamed rather than re-deriving them. */
    uint8_t a, b, c, d, e, f, g;
} Event;

#define MAX_EVENTS 64

typedef struct {
    uint16_t tick;
    uint8_t  mode;
    uint8_t  phase;
    Player   players[MAX_PLAYERS];
    uint8_t  nPlayers;
    Bomb     bombs[MAX_BOMBS];
    uint8_t  nBombs;
    Pickup   pickups[MAX_PICKUPS];
    uint8_t  nPickups;
    uint8_t  tiles[MAP_W * MAP_H];
    uint32_t seed;
    uint32_t rng;
    uint8_t  wins[MAX_PLAYERS];

    /* dirty-tile range since last STATE emit, [lo, hi). */
    uint16_t dirty_lo;
    uint16_t dirty_hi;

    /* per-tick event queue */
    Event    events[MAX_EVENTS];
    uint8_t  nEvents;

    /* end-of-round bookkeeping */
    uint8_t  round_end_timer;
    uint8_t  match_end_timer;  /* hold the final screen for ~5 s */

    /* Mode overlay state — battle royale ring + legacy sudden death. */
    uint8_t  shrink_ring;       /* number of rings of lava already dropped */
    uint16_t last_shrink_tick;  /* dedup guard so a single tick can't fire twice */
    uint16_t round;             /* round index within the current match */

    /* Per-match win-target override (0 == use MODE_CFG default). Set via
     * OP_LOBBY_CMD SET_WINS_TARGET (1..9). Read by game_target_wins(). */
    uint8_t  wins_target_override;

    /* Round-progress tick: updated whenever a real event happens (kill,
     * brick broken). Used as the stall reference for the shrink trigger
     * below — if the round goes too long with no progress, we force a
     * resolution by shrinking the arena instead of declaring a draw. */
    uint16_t round_progress_tick;

    /* Sudden-death "shrink arena" state.
     *
     * Once a round stalls long enough (SHRINK_GRACE_TICKS with no progress),
     * the engine starts converting playable cells to TK_WALL at 3 cells/sec
     * in a clockwise spiral starting from the top-left of the playable area.
     * Any player still standing on a converted cell dies (sentinel 0xFF
     * killer). Bombs on converted cells are forced to detonate this tick;
     * pickups are burned. The sequence skips intrinsic walls (outer ring +
     * pillar grid) so every step is a visible map change rather than a
     * no-op repaint of an already-wall tile. Reset per round. */
    uint16_t shrink_seq[MAP_W * MAP_H]; /* packed (y*MAP_W + x) cell indices */
    uint16_t shrink_nseq;               /* live length of shrink_seq */
    uint16_t shrink_idx;                /* how many cells already converted */
    uint16_t shrink_anchor_tick;        /* tick at which shrinking started */
    uint8_t  shrink_active;             /* 1 once SHRINK_GRACE_TICKS elapsed */
} Game;

/* Sudden-death pacing — exposed in the header so tests / firmware see the
 * same constants the engine uses. */
#define SHRINK_GRACE_TICKS    (TICK_HZ * 60) /* stall window before shrink */
#define SHRINK_INTERVAL_TICKS (TICK_HZ / 3)  /* 10 ticks = 3 cells per second */

void    game_init(Game *g, uint8_t mode, uint32_t seed);
int     game_join(Game *g, const char *name, uint8_t color);
void    game_set_input(Game *g, uint8_t pid, uint8_t bits);
void    game_tick(Game *g);
void    game_apply_pickup(Game *g, uint8_t pid, uint8_t kind);

/* Mark a slot gone (bot removed or human disconnected in LOBBY). The slot
 * is NOT compacted — pids remain stable on the wire. Subsequent ticks skip
 * gone players for movement, ready-gate, STATE, and roster. Returns 0 if
 * pid was actually changed (i.e. previously not gone), -1 otherwise. */
int     game_remove_slot(Game *g, uint8_t pid);

/* Mode lookup (wins target). Reads `g->wins_target_override` first; falls
 * back to MODE_CFG[mode].target_wins when override == 0. */
uint8_t game_target_wins(const Game *g);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif
