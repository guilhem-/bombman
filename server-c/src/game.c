/*
 * bombman game simulation — single-snapshot, fixed-size, no malloc.
 * 30 Hz tick. Mirrors src/shared/state.js layout and modes.js semantics.
 */
#include "game.h"
#include "bot.h"
#include "modes.h"

#include <string.h>

/* Forward declarations for helpers used before their definitions. */
static void detonate_at(Game *g, int idx);
static int  bomb_at_tile(Game *g, int tx, int ty);

/* xorshift32 — deterministic from seed, lets the JS client regenerate the
 * brick layout for first paint. */
static uint32_t xs32(uint32_t *s) {
    uint32_t x = *s;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *s = x ? x : 0x12345678u;
    return *s;
}

uint8_t game_target_wins(const Game *g) {
    if (g && g->wins_target_override) return g->wins_target_override;
    uint8_t mode = g ? g->mode : 0;
    if (mode < 4) return MODE_CFG[mode].target_wins;
    return 3;
}

int game_remove_slot(Game *g, uint8_t pid) {
    if (!g || pid >= g->nPlayers) return -1;
    Player *p = &g->players[pid];
    if (p->gone) return -1;
    p->gone = 1;
    p->ready = 0;
    p->flags = 0;        /* no PF_ALIVE — exits all blast / collision checks */
    p->input_bits = 0;
    p->prev_input = 0;
    p->hp = 0;
    /* Refund any bombs they had in flight so the global cap doesn't leak. */
    /* (bombs are owned via pid; they'll detonate normally — no need to nuke.) */
    return 0;
}

static inline uint8_t *tile_at(Game *g, int tx, int ty) {
    return &g->tiles[(unsigned)ty * MAP_W + (unsigned)tx];
}
static inline uint8_t tile_get(const Game *g, int tx, int ty) {
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return TK_WALL;
    return g->tiles[(unsigned)ty * MAP_W + (unsigned)tx];
}

static void mark_dirty(Game *g, int idx) {
    if (g->dirty_lo == g->dirty_hi) {
        g->dirty_lo = (uint16_t)idx;
        g->dirty_hi = (uint16_t)(idx + 1);
    } else {
        if ((uint16_t)idx < g->dirty_lo) g->dirty_lo = (uint16_t)idx;
        if ((uint16_t)(idx + 1) > g->dirty_hi) g->dirty_hi = (uint16_t)(idx + 1);
    }
}

static void set_tile(Game *g, int tx, int ty, uint8_t v) {
    int idx = ty * MAP_W + tx;
    if (g->tiles[idx] == v) return;
    g->tiles[idx] = v;
    mark_dirty(g, idx);
}

static void push_event(Game *g, uint8_t kind, uint8_t a, uint8_t b, uint8_t c, uint8_t d) {
    if (g->nEvents >= MAX_EVENTS) return;
    Event *e = &g->events[g->nEvents++];
    e->kind = kind;
    e->a = a; e->b = b; e->c = c; e->d = d;
    e->e = 0; e->f = 0; e->g = 0;
}

/* Variant for events that need more than 4 payload bytes (EXPLOSION). */
static void push_event7(Game *g, uint8_t kind,
                        uint8_t a, uint8_t b, uint8_t c, uint8_t d,
                        uint8_t e_, uint8_t f_, uint8_t g_) {
    if (g->nEvents >= MAX_EVENTS) return;
    Event *e = &g->events[g->nEvents++];
    e->kind = kind;
    e->a = a; e->b = b; e->c = c; e->d = d;
    e->e = e_; e->f = f_; e->g = g_;
}

/* Spawn corners for up to 8 players. */
static const uint8_t SPAWN_TX[MAX_PLAYERS] = { 1, 13, 1, 13, 7, 1, 13, 7 };
static const uint8_t SPAWN_TY[MAX_PLAYERS] = { 1, 11, 11, 1, 1, 7, 7, 11 };

/* Cell is intrinsically a wall (outer ring or even/even pillar) — these are
 * laid down in game_init and never become passable. Used to filter the
 * shrink spiral so each shrink tick advances onto a fresh playable cell
 * instead of overwriting an already-wall tile (no-op visually, and would
 * make the first ~17 s of shrinking invisible to the player). */
static inline int is_intrinsic_wall(int x, int y) {
    if (x <= 0 || y <= 0 || x >= MAP_W - 1 || y >= MAP_H - 1) return 1;
    return ((x & 1) == 0) && ((y & 1) == 0);
}

/* Build the shrink walk: a clockwise spiral over the playable area starting
 * at the top-left, skipping intrinsic walls. Deterministic from MAP_W/MAP_H
 * so we can precompute once and reuse across rounds (only shrink_idx +
 * shrink_anchor_tick reset per round). */
static void build_shrink_sequence(Game *g) {
    g->shrink_nseq = 0;
    int x0 = 1, y0 = 1, x1 = MAP_W - 2, y1 = MAP_H - 2;
    while (x0 <= x1 && y0 <= y1) {
        for (int x = x0; x <= x1; x++) {
            if (!is_intrinsic_wall(x, y0))
                g->shrink_seq[g->shrink_nseq++] = (uint16_t)(y0 * MAP_W + x);
        }
        for (int y = y0 + 1; y <= y1; y++) {
            if (!is_intrinsic_wall(x1, y))
                g->shrink_seq[g->shrink_nseq++] = (uint16_t)(y * MAP_W + x1);
        }
        if (y1 > y0) {
            for (int x = x1 - 1; x >= x0; x--) {
                if (!is_intrinsic_wall(x, y1))
                    g->shrink_seq[g->shrink_nseq++] = (uint16_t)(y1 * MAP_W + x);
            }
        }
        if (x1 > x0) {
            for (int y = y1 - 1; y > y0; y--) {
                if (!is_intrinsic_wall(x0, y))
                    g->shrink_seq[g->shrink_nseq++] = (uint16_t)(y * MAP_W + x0);
            }
        }
        x0++; y0++; x1--; y1--;
    }
}

void game_init(Game *g, uint8_t mode, uint32_t seed) {
    memset(g, 0, sizeof(*g));
    g->mode = mode;
    g->seed = seed ? seed : 1;
    g->rng  = g->seed;
    g->phase = PHASE_LOBBY;

    /* Build map: outer wall, alternating pillar grid, then bricks on
     * remaining empties (~50%), keeping spawn corners + their L-neighbours
     * clear so freshly-spawned players aren't boxed in. */
    for (int y = 0; y < MAP_H; y++) {
        for (int x = 0; x < MAP_W; x++) {
            uint8_t v;
            if (x == 0 || y == 0 || x == MAP_W-1 || y == MAP_H-1) {
                v = TK_WALL;
            } else if ((x & 1) == 0 && (y & 1) == 0) {
                v = TK_WALL;       /* pillar grid */
            } else {
                v = TK_EMPTY;      /* candidate for brick */
            }
            g->tiles[y * MAP_W + x] = v;
        }
    }
    /* Sprinkle bricks ~50% on empty tiles. */
    for (int y = 1; y < MAP_H - 1; y++) {
        for (int x = 1; x < MAP_W - 1; x++) {
            if (g->tiles[y * MAP_W + x] == TK_EMPTY) {
                if ((xs32(&g->rng) & 1) == 0) {
                    g->tiles[y * MAP_W + x] = TK_BRICK;
                }
            }
        }
    }
    /* Clear spawn corners + immediate neighbours. */
    for (int i = 0; i < MAX_PLAYERS; i++) {
        int sx = SPAWN_TX[i], sy = SPAWN_TY[i];
        static const int dx[] = { 0, 1, 0, -1, 0 };
        static const int dy[] = { 0, 0, 1, 0, -1 };
        for (int k = 0; k < 5; k++) {
            int x = sx + dx[k], y = sy + dy[k];
            if (x < 1 || y < 1 || x >= MAP_W-1 || y >= MAP_H-1) continue;
            if (g->tiles[y * MAP_W + x] == TK_BRICK) {
                g->tiles[y * MAP_W + x] = TK_EMPTY;
            }
        }
    }
    /* Mark full map dirty so the first STATE keyframe carries the whole
     * thing even when tick==0. */
    g->dirty_lo = 0;
    g->dirty_hi = MAP_W * MAP_H;

    /* Shrink-arena spiral: precomputed once per round (deterministic from
     * MAP_W/MAP_H — bricks aren't in the sequence, only intrinsic walls
     * are filtered out). Per-round runtime state (shrink_idx, shrink_active,
     * shrink_anchor_tick) is already zeroed by the memset above. */
    build_shrink_sequence(g);
}

int game_join(Game *g, const char *name, uint8_t color) {
    if (g->nPlayers >= MAX_PLAYERS) return -1;
    int pid = g->nPlayers++;
    Player *p = &g->players[pid];
    memset(p, 0, sizeof(*p));
    p->id = (uint8_t)pid;
    p->color = color;
    p->flags = PF_ALIVE;
    p->hp    = 1;
    p->bombs_max = 1;
    p->bombs_active = 0;
    p->power = 1;          /* small bomb on spawn — pick up FIRE to grow */
    p->speed = 2;
    p->ready = 0; /* humans must press READY; main.c flips this for bots. */
    p->x16 = (int16_t)(SPAWN_TX[pid] * TILE + TILE/2);
    p->y16 = (int16_t)(SPAWN_TY[pid] * TILE + TILE/2);
    size_t n = 0;
    if (name) {
        while (n < sizeof(p->name) - 1 && name[n]) { p->name[n] = name[n]; n++; }
    }
    p->name[n] = '\0';

    /* Joining never auto-starts anymore — the LOBBY phase waits for explicit
     * READY toggles. The phase machine in game_tick() handles the transition. */
    return pid;
}

void game_set_input(Game *g, uint8_t pid, uint8_t bits) {
    if (pid >= g->nPlayers) return;
    Player *p = &g->players[pid];
    /* INPUT bit 6 = ready toggle. Only meaningful in LOBBY; consumed here and
     * NOT mixed into gameplay input_bits. The client toggles its own boolean
     * and re-emits an edge-triggered INPUT to flip the flag. Bots are pre-marked
     * ready=1 by the spawner and must NOT be clobbered by their own gameplay
     * inputs (which never carry bit 6). */
    if (g->phase == PHASE_LOBBY && !p->is_bot) {
        p->ready = (bits >> 6) & 1u;
    }
    p->input_bits = bits & 0x3F;
}

/* ---- collision: AABB half-tile against solid tiles ------------------ */

/* Player AABB half-extent in sub-tile units. Half a tile = 8. We use 7 so
 * the player just barely fits through a 1-tile corridor. */
#define HALF 7

static int solid(uint8_t t) {
    return t == TK_WALL || t == TK_BRICK || t == TK_RUBBLE;
}

/* Is the rect [x-HALF, x+HALF] x [y-HALF, y+HALF] clear of solid tiles?
 * `ghost` players pass through bricks (but not walls). Bombs are solid
 * EXCEPT for any bomb whose tile is currently overlapped by the player's
 * pre-move AABB — that's the "walk off your own bomb" exemption. We pass
 * the pre-move position via (cur_x16, cur_y16) instead of a single tile so
 * the exemption tracks the AABB span (HALF=7 in a 16-unit tile means the
 * player overlaps 2 tiles for most of the cross-tile transit). With the
 * old "single centre tile" check, players got stuck the instant their
 * centre crossed off the bomb tile — they couldn't escape their own bomb.
 *
 * `kick=1` lets the caller learn which bomb was hit so it can push it. */
static int rect_clear(const Game *g, int x16, int y16,
                      int cur_x16, int cur_y16,
                      int ghost, int kick,
                      int *kicked_bomb_idx) {
    int x0 = (x16 - HALF) / TILE;
    int x1 = (x16 + HALF) / TILE;
    int y0 = (y16 - HALF) / TILE;
    int y1 = (y16 + HALF) / TILE;
    for (int ty = y0; ty <= y1; ty++) {
        for (int tx = x0; tx <= x1; tx++) {
            uint8_t t = tile_get(g, tx, ty);
            if (t == TK_WALL || t == TK_RUBBLE) return 0;
            if (t == TK_BRICK && !ghost) return 0;
        }
    }
    /* Pre-move AABB span — bombs in this rectangle are walkable for us
     * until our hitbox fully leaves the bomb tile. */
    int cx0 = (cur_x16 - HALF) / TILE;
    int cx1 = (cur_x16 + HALF) / TILE;
    int cy0 = (cur_y16 - HALF) / TILE;
    int cy1 = (cur_y16 + HALF) / TILE;
    for (int i = 0; i < g->nBombs; i++) {
        int btx = g->bombs[i].x16 / TILE;
        int bty = g->bombs[i].y16 / TILE;
        if (btx >= cx0 && btx <= cx1 && bty >= cy0 && bty <= cy1) continue;
        if (btx >= x0 && btx <= x1 && bty >= y0 && bty <= y1) {
            if (kick && kicked_bomb_idx) {
                *kicked_bomb_idx = i;
                /* Treat as blocking — kicker doesn't pass through, but tells
                 * the caller which bomb to push. */
            }
            return 0;
        }
    }
    return 1;
}

/* Corridor-snap helper: when the player tries to move along an axis they're
 * slightly mis-aligned on, nudge them onto the nearest tile centre on the
 * OTHER axis so the move can actually happen. This is the "corner-cut" UX
 * that classic Bomberman has — the player doesn't need to land pixel-perfect
 * on a tile centre to turn. Tolerance is HALF (7 sub-units) so a player can
 * turn from within roughly the centre 7/16 of the tile. */
static void corridor_snap(Game *g, Player *p, int dx, int dy) {
    /* dx XOR dy must be set — turning, not stopping. */
    if (dx) {
        /* Moving horizontally: snap y to the nearest tile centre if the
         * target row would otherwise be obstructed by mis-alignment. */
        int ty = (p->y16) / TILE;
        int snap_y = (int)(ty * TILE + TILE / 2);
        int off = p->y16 - snap_y;
        if (off == 0) return;
        if (off > HALF || off < -HALF) return;
        int step = (off > 0) ? -1 : 1;
        int try_y = p->y16 + step;
        int ghost = (p->flags & PF_GHOST) ? 1 : 0;
        if (rect_clear(g, p->x16, try_y, p->x16, p->y16, ghost, 0, NULL)) {
            p->y16 = (int16_t)try_y;
        }
    } else if (dy) {
        int tx = (p->x16) / TILE;
        int snap_x = (int)(tx * TILE + TILE / 2);
        int off = p->x16 - snap_x;
        if (off == 0) return;
        if (off > HALF || off < -HALF) return;
        int step = (off > 0) ? -1 : 1;
        int try_x = p->x16 + step;
        int ghost = (p->flags & PF_GHOST) ? 1 : 0;
        if (rect_clear(g, try_x, p->y16, p->x16, p->y16, ghost, 0, NULL)) {
            p->x16 = (int16_t)try_x;
        }
    }
}

static void try_move(Game *g, Player *p, int dx, int dy) {
    if (p->speed == 0) return;
    int step = p->speed;
    int new_x = p->x16 + dx * step;
    int new_y = p->y16 + dy * step;
    int cur_x = p->x16;
    int cur_y = p->y16;
    int ghost = (p->flags & PF_GHOST) ? 1 : 0;
    int has_kick = (p->flags & PF_KICK) ? 1 : 0;

    if (dx) {
        int kicked = -1;
        if (rect_clear(g, new_x, p->y16, cur_x, cur_y, ghost, has_kick, &kicked)) {
            p->x16 = (int16_t)new_x;
        } else if (has_kick && kicked >= 0) {
            /* Kick: set bomb velocity in the kick direction. The bomb will
             * slide each tick until it hits something. */
            Bomb *b = &g->bombs[kicked];
            if (b->vx == 0 && b->vy == 0) {
                b->vx = (int8_t)(dx * 4); /* 4 sub-tile units / tick */
                b->vy = 0;
            }
        } else {
            /* Blocked but maybe just mis-aligned on the perpendicular axis —
             * nudge onto the tile centre row so the next tick can advance. */
            corridor_snap(g, p, dx, 0);
        }
        p->facing = (dx > 0) ? 0 : 1;
    }
    if (dy) {
        int kicked = -1;
        if (rect_clear(g, p->x16, new_y, cur_x, cur_y, ghost, has_kick, &kicked)) {
            p->y16 = (int16_t)new_y;
        } else if (has_kick && kicked >= 0) {
            Bomb *b = &g->bombs[kicked];
            if (b->vx == 0 && b->vy == 0) {
                b->vx = 0;
                b->vy = (int8_t)(dy * 4);
            }
        } else {
            corridor_snap(g, p, 0, dy);
        }
        p->facing = (dy > 0) ? 2 : 3;
    }
}

/* ---- bombs / explosions --------------------------------------------- */

static int bomb_at_tile(Game *g, int tx, int ty) {
    for (int i = 0; i < g->nBombs; i++) {
        if (g->bombs[i].x16 / TILE == tx && g->bombs[i].y16 / TILE == ty) return i;
    }
    return -1;
}

static int pickup_at_tile(Game *g, int tx, int ty) {
    for (int i = 0; i < g->nPickups; i++) {
        if (g->pickups[i].tx == tx && g->pickups[i].ty == ty) return i;
    }
    return -1;
}

/* Place a single bomb at (tx,ty) for `p`, respecting caps. Returns 1 if
 * placed. Out-of-line so line_bomb can call it in a tight loop. */
static int place_bomb_at(Game *g, Player *p, int tx, int ty) {
    if (p->bombs_active >= p->bombs_max) return 0;
    if (g->nBombs >= MAX_BOMBS) return 0;
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return 0;
    if (solid(tile_get(g, tx, ty))) return 0;
    if (bomb_at_tile(g, tx, ty) >= 0) return 0;
    Bomb *b = &g->bombs[g->nBombs++];
    memset(b, 0, sizeof(*b));
    b->x16 = (int16_t)(tx * TILE + TILE/2);
    b->y16 = (int16_t)(ty * TILE + TILE/2);
    b->owner = p->id;
    b->fuse  = BOMB_FUSE_TICKS;
    b->power = p->power;
    p->bombs_active++;
    push_event(g, EVT_BOMB_PLACED, p->id, (uint8_t)tx, (uint8_t)ty, p->power);
    return 1;
}

static void try_place_bomb(Game *g, Player *p) {
    int tx = p->x16 / TILE;
    int ty = p->y16 / TILE;
    if (!place_bomb_at(g, p, tx, ty)) return;

    /* LINE_BOMB: also drop bombs in the facing direction until we run into
     * a wall, brick, edge, or our bomb cap. The initial bomb is at (tx,ty);
     * we walk outward from there. */
    if (p->flags & PF_LINE_BOMB) {
        static const int DX[4] = {  1, -1,  0,  0 };
        static const int DY[4] = {  0,  0,  1, -1 };
        int dir = p->facing & 3;
        int x = tx, y = ty;
        while (p->bombs_active < p->bombs_max && g->nBombs < MAX_BOMBS) {
            x += DX[dir];
            y += DY[dir];
            if (x < 0 || y < 0 || x >= MAP_W || y >= MAP_H) break;
            uint8_t t = tile_get(g, x, y);
            if (t == TK_WALL || t == TK_BRICK || t == TK_RUBBLE) break;
            if (bomb_at_tile(g, x, y) >= 0) continue;
            if (!place_bomb_at(g, p, x, y)) break;
        }
    }
}

/* PUNCH: if `p` has the punch ability and the action button just went down,
 * find own adjacent bomb in facing dir and launch it 3 tiles. */
static void try_punch(Game *g, Player *p) {
    if (!(p->flags & PF_PUNCH)) return;
    static const int DX[4] = {  1, -1,  0,  0 };
    static const int DY[4] = {  0,  0,  1, -1 };
    int dir = p->facing & 3;
    int tx = p->x16 / TILE + DX[dir];
    int ty = p->y16 / TILE + DY[dir];
    int bi = bomb_at_tile(g, tx, ty);
    if (bi < 0) return;
    Bomb *b = &g->bombs[bi];
    if (b->vx || b->vy) return;  /* already moving */
    /* Hop the bomb 3 tiles in the facing dir at 16 sub-tile units / tick
     * (i.e. one tile per tick — feels punchy at 30 Hz). */
    b->vx = (int8_t)(DX[dir] * 16);
    b->vy = (int8_t)(DY[dir] * 16);
    b->hops_left = 3;
}

/* DASH: action button consumes the dash if available, teleports `p` one
 * tile in the facing dir. No-clips bricks but not walls or edges. */
static void try_dash(Game *g, Player *p) {
    if (!(p->flags & PF_DASH)) return;
    if (p->dash_cooldown > 0) return;
    static const int DX[4] = {  1, -1,  0,  0 };
    static const int DY[4] = {  0,  0,  1, -1 };
    int dir = p->facing & 3;
    int target_tx = p->x16 / TILE + DX[dir];
    int target_ty = p->y16 / TILE + DY[dir];
    if (target_tx < 1 || target_ty < 1
        || target_tx >= MAP_W - 1 || target_ty >= MAP_H - 1) return;
    if (tile_get(g, target_tx, target_ty) == TK_WALL) return;
    p->x16 = (int16_t)(target_tx * TILE + TILE/2);
    p->y16 = (int16_t)(target_ty * TILE + TILE/2);
    p->dash_cooldown = (uint8_t)TICK_HZ; /* 1 s between dashes */
    p->flags &= (uint8_t)~PF_DASH; /* one-shot consumable */
}

static void detonate_at(Game *g, int idx);

/* Damage a tile via blast at (tx,ty). Returns 1 if blast should stop (wall). */
static int blast_tile(Game *g, int tx, int ty) {
    uint8_t t = tile_get(g, tx, ty);
    if (t == TK_WALL) return 1;
    if (t == TK_BRICK) {
        set_tile(g, tx, ty, TK_EMPTY);
        /* Tell the client a brick crumbled at (tx,ty) so it can render a
         * shatter animation. Without this the brick texture just swaps to
         * empty when the tile delta arrives in STATE — no visible feedback. */
        push_event(g, EVT_BRICK_BROKEN, (uint8_t)tx, (uint8_t)ty, 0, 0);
        /* 30% chance to drop a pickup. The kind comes from the mode's
         * pickup mask via modes_pick_kind() so LEGACY stays original-bomberman
         * and FUN gets the wild bag — no per-mode literal table here. */
        if (g->nPickups < MAX_PICKUPS && (xs32(&g->rng) % 100u) < 30u) {
            uint8_t kind = modes_pick_kind(g->mode, &g->rng);
            if (kind != PK_NONE) {
                Pickup *pk = &g->pickups[g->nPickups++];
                pk->tx = (uint8_t)tx;
                pk->ty = (uint8_t)ty;
                pk->kind = kind;
            }
        }
        return 1; /* brick stops blast */
    }
    /* Players standing on this tile take fatal damage. PF_SHIELD absorbs the
     * first hit and is consumed; PF_GHOST does *not* save you from blast,
     * only from brick collision. */
    for (int i = 0; i < g->nPlayers; i++) {
        Player *p = &g->players[i];
        if (!(p->flags & PF_ALIVE)) continue;
        int px = p->x16 / TILE, py = p->y16 / TILE;
        if (px != tx || py != ty) continue;
        if (p->flags & PF_SHIELD) {
            p->flags &= (uint8_t)~PF_SHIELD;
            continue;
        }
        p->hp = 0;
        p->flags &= (uint8_t)~PF_ALIVE;
        push_event(g, EVT_KILL, 0xFF, p->id, 0, 0);
        g->round_progress_tick = g->tick;  /* watchdog: real progress happened */
    }
    /* Chain other bombs (set their fuse to 1). */
    int bi = bomb_at_tile(g, tx, ty);
    if (bi >= 0 && g->bombs[bi].fuse > 1) g->bombs[bi].fuse = 1;
    /* Pickups get destroyed by flame. We emit EVT_PICKUP_TAKEN with the
     * sentinel pid 0xFF so the client can render a "burned" animation
     * instead of the flying-icon-to-HUD effect that signals a real pickup. */
    int pi = pickup_at_tile(g, tx, ty);
    if (pi >= 0) {
        push_event(g, EVT_PICKUP_TAKEN, 0xFF,
                   (uint8_t)tx, (uint8_t)ty, g->pickups[pi].kind);
        g->pickups[pi] = g->pickups[--g->nPickups];
    }
    return 0;
}

static void detonate_at(Game *g, int idx) {
    Bomb b = g->bombs[idx];
    int tx = b.x16 / TILE, ty = b.y16 / TILE;
    /* Remove this bomb first so chain reactions don't re-trigger us. */
    g->bombs[idx] = g->bombs[--g->nBombs];
    /* Refund slot to owner. */
    if (b.owner < g->nPlayers && g->players[b.owner].bombs_active > 0) {
        g->players[b.owner].bombs_active--;
    }
    /* Center tile damage. */
    blast_tile(g, tx, ty);
    /* Walk each arm, capture the reach (number of tiles past centre where
     * flame is placed) so the client can paint EXACTLY those tiles instead
     * of re-deriving from its own (possibly stale) tile view. Walls block
     * outright (no flame); bricks/rubble burn once (flame placed, then stop). */
    static const int DX[4] = { 1, -1, 0, 0 };
    static const int DY[4] = { 0, 0, 1, -1 };
    uint8_t reach[4] = { 0, 0, 0, 0 };  /* east, west, south, north */
    for (int d = 0; d < 4; d++) {
        for (int r = 1; r <= b.power; r++) {
            int nx = tx + DX[d] * r;
            int ny = ty + DY[d] * r;
            uint8_t t = tile_get(g, nx, ny);
            if (t == TK_WALL) break;            /* no flame past a wall */
            reach[d] = (uint8_t)r;              /* flame placed on this tile */
            blast_tile(g, nx, ny);              /* damage tile (brick→empty, players, chains) */
            if (t == TK_BRICK || t == TK_RUBBLE) break;
        }
    }
    push_event7(g, EVT_EXPLOSION,
                (uint8_t)tx, (uint8_t)ty, b.power,
                reach[0], reach[1], reach[2], reach[3]);
}

/* ---- bomb sliding (kick / punch) ------------------------------------ */

/* Is the tile at (tx,ty) free of solids, bombs, and live players? Used by
 * sliding-bomb collision. */
static int tile_free_for_bomb(const Game *g, int tx, int ty, int self_idx) {
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return 0;
    uint8_t t = tile_get(g, tx, ty);
    if (t == TK_WALL || t == TK_BRICK || t == TK_RUBBLE) return 0;
    for (int i = 0; i < g->nBombs; i++) {
        if (i == self_idx) continue;
        if (g->bombs[i].x16 / TILE == tx && g->bombs[i].y16 / TILE == ty) return 0;
    }
    for (int i = 0; i < g->nPlayers; i++) {
        const Player *p = &g->players[i];
        if (!(p->flags & PF_ALIVE)) continue;
        if (p->x16 / TILE == tx && p->y16 / TILE == ty) return 0;
    }
    return 1;
}

static void slide_bombs(Game *g) {
    for (int i = 0; i < g->nBombs; i++) {
        Bomb *b = &g->bombs[i];
        if (b->vx == 0 && b->vy == 0) continue;

        int cur_tx = b->x16 / TILE;
        int cur_ty = b->y16 / TILE;
        int nx = b->x16 + b->vx;
        int ny = b->y16 + b->vy;
        int next_tx = nx / TILE;
        int next_ty = ny / TILE;

        /* Cross-tile? Check the destination tile for collisions. */
        if (next_tx != cur_tx || next_ty != cur_ty) {
            if (!tile_free_for_bomb(g, next_tx, next_ty, i)) {
                /* Snap to center of current tile, stop sliding. */
                b->x16 = (int16_t)(cur_tx * TILE + TILE/2);
                b->y16 = (int16_t)(cur_ty * TILE + TILE/2);
                b->vx = 0; b->vy = 0;
                b->hops_left = 0;
                continue;
            }
            /* Punched-bomb hop counter: each tile crossing consumes a hop. */
            if (b->hops_left > 0) {
                if (--b->hops_left == 0) {
                    /* Snap to centre of the destination tile, stop. */
                    b->x16 = (int16_t)(next_tx * TILE + TILE/2);
                    b->y16 = (int16_t)(next_ty * TILE + TILE/2);
                    b->vx = 0; b->vy = 0;
                    continue;
                }
            }
        }
        b->x16 = (int16_t)nx;
        b->y16 = (int16_t)ny;
    }
}

/* ---- pickup pickup-on-walk ------------------------------------------ */

void game_apply_pickup(Game *g, uint8_t pid, uint8_t kind) {
    if (pid >= g->nPlayers) return;
    Player *p = &g->players[pid];
    switch (kind) {
        case PK_FIRE:      if (p->power < 8) p->power++; break;
        case PK_BOMB:      if (p->bombs_max < 8) p->bombs_max++; break;
        case PK_SPEED:     if (p->speed < 6) p->speed++; break;
        case PK_KICK:      p->flags |= PF_KICK; break;
        case PK_PUNCH:     p->flags |= PF_PUNCH; break;
        case PK_GHOST:     p->flags |= PF_GHOST;
                           p->ghost_ticks = (uint16_t)(TICK_HZ * 5); /* 5 s */
                           break;
        case PK_SHIELD:    p->flags |= PF_SHIELD; break;
        case PK_LINE_BOMB: p->flags |= PF_LINE_BOMB; break;
        case PK_DASH:      p->flags |= PF_DASH; p->dash_cooldown = 0; break;
        default: break;
    }
}

/* ---- tick ----------------------------------------------------------- */

/* Rebuild the arena for a new round, keeping wins and join slots. The map
 * regen seed mixes the original `seed` with the round index so each round
 * looks different but a replay of the same seed is deterministic. */
static void start_new_round(Game *g) {
    uint8_t wins_save[MAX_PLAYERS];
    memcpy(wins_save, g->wins, sizeof(wins_save));
    Player saved[MAX_PLAYERS];
    memcpy(saved, g->players, sizeof(saved));
    uint8_t nP = g->nPlayers;
    uint16_t round_save = (uint16_t)(g->round + 1);
    uint32_t seed_save = g->seed;
    uint8_t  mode_save = g->mode;

    game_init(g, mode_save, seed_save + (uint32_t)round_save * 7919u);
    g->seed  = seed_save; /* keep original seed for client replay */
    g->round = round_save;
    memcpy(g->wins, wins_save, sizeof(wins_save));
    g->nPlayers = nP;
    for (int i = 0; i < nP; i++) {
        Player *p = &g->players[i];
        Player old = saved[i];
        memset(p, 0, sizeof(*p));
        /* Carry identity + match-level stats, reset per-round state. */
        p->id    = old.id;
        p->color = old.color;
        memcpy(p->name, old.name, sizeof(p->name));
        p->is_bot        = old.is_bot;
        p->bot_diff_pref = old.bot_diff_pref;
        /* Resolve the random preference (3) into a concrete 0..2 fresh for
         * every round — so a "random" bot can flip personality between
         * rounds. Fixed preferences carry through unchanged. */
        p->bot_diff      = bot_resolve_diff(old.bot_diff_pref);
        p->gone          = old.gone;
        p->flags         = old.gone ? 0 : PF_ALIVE;
        p->hp            = old.gone ? 0 : 1;
        p->bombs_max     = 1;
        p->power         = 1;
        p->speed         = 2;
        p->facing        = 0;
        p->x16 = (int16_t)(SPAWN_TX[i] * TILE + TILE/2);
        p->y16 = (int16_t)(SPAWN_TY[i] * TILE + TILE/2);
    }
    g->phase = PHASE_PLAYING;
    g->round_progress_tick = g->tick;
    /* Reset shrink state for the new round. The sequence itself is
     * re-built by game_init() above; only the per-round cursor + anchor
     * need clearing. */
    g->shrink_idx = 0;
    g->shrink_active = 0;
    g->shrink_anchor_tick = 0;
}

/* Convert one cell to TK_WALL as part of the shrink, killing anything
 * occupying it. Symmetric with blast_tile() in spirit (kill players, burn
 * pickups, force-detonate bombs) but the cell becomes permanent wall
 * rather than the brick → empty transition a blast performs. */
static void apply_shrink_at(Game *g, int tx, int ty) {
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return;
    /* Tile flip. set_tile is a no-op if already TK_WALL, so this is safe
     * even if the spiral somehow revisits a wall — but build_shrink_sequence
     * filters those out so it shouldn't. */
    set_tile(g, tx, ty, TK_WALL);
    /* Force any bomb here to detonate this tick — otherwise it'd be sealed
     * inside the new wall, never expire, and leak the owner's bomb slot. */
    for (int i = 0; i < g->nBombs; i++) {
        if (g->bombs[i].x16 / TILE == tx && g->bombs[i].y16 / TILE == ty) {
            g->bombs[i].fuse = 1;
        }
    }
    /* Any alive player on this cell dies. 0xFF sentinel = environmental.
     * Bumps round_progress_tick so the watchdog stays "fresh" (and so the
     * shrink itself doesn't immediately retrigger via its own kills). */
    for (int i = 0; i < g->nPlayers; i++) {
        Player *p = &g->players[i];
        if (!(p->flags & PF_ALIVE)) continue;
        int px = p->x16 / TILE, py = p->y16 / TILE;
        if (px != tx || py != ty) continue;
        if (p->flags & PF_SHIELD) { p->flags &= (uint8_t)~PF_SHIELD; continue; }
        p->hp = 0;
        p->flags &= (uint8_t)~PF_ALIVE;
        push_event(g, EVT_KILL, 0xFF, p->id, 0, 0);
        g->round_progress_tick = g->tick;
    }
    /* Burn any pickup sitting on the new wall. Same sentinel scheme as
     * blast_tile so the client renders the "destroyed by environment"
     * visual rather than the fly-to-HUD pickup-collected one. */
    int pi = pickup_at_tile(g, tx, ty);
    if (pi >= 0) {
        push_event(g, EVT_PICKUP_TAKEN, 0xFF, (uint8_t)tx, (uint8_t)ty,
                   g->pickups[pi].kind);
        g->pickups[pi] = g->pickups[--g->nPickups];
    }
}

/* Drive the shrink each PLAYING tick. Triggers after SHRINK_GRACE_TICKS of
 * stalled round progress (replacing the old "declare draw" path). Once
 * active, converts one cell every SHRINK_INTERVAL_TICKS ticks. Continues
 * until alive ≤ 1 (handled by the win check below) or the sequence runs
 * out. */
static void drive_shrink(Game *g) {
    if (g->phase != PHASE_PLAYING) return;
    if (!g->shrink_active) {
        uint16_t stall = (uint16_t)(g->tick - g->round_progress_tick);
        if (stall < SHRINK_GRACE_TICKS) return;
        g->shrink_active = 1;
        g->shrink_anchor_tick = g->tick;
    }
    uint16_t elapsed = (uint16_t)(g->tick - g->shrink_anchor_tick);
    uint16_t target  = (uint16_t)(elapsed / SHRINK_INTERVAL_TICKS);
    while (g->shrink_idx < target && g->shrink_idx < g->shrink_nseq) {
        uint16_t cidx = g->shrink_seq[g->shrink_idx++];
        int tx = (int)(cidx % MAP_W);
        int ty = (int)(cidx / MAP_W);
        apply_shrink_at(g, tx, ty);
    }
}

/* Wipe match-level state and start a brand-new match. Players keep their
 * slots and names but lose every powerup and the wins ladder.
 * Unused since the ready-gate change (MATCH_END now falls back to LOBBY and
 * the explicit READY toggle triggers the next match); kept around for future
 * "rematch immediately" UX. */
__attribute__((unused))
static void start_new_match(Game *g) {
    Player saved[MAX_PLAYERS];
    memcpy(saved, g->players, sizeof(saved));
    uint8_t nP = g->nPlayers;
    uint32_t seed = g->seed + (uint32_t)g->tick * 2654435761u;
    uint8_t mode = g->mode;

    game_init(g, mode, seed);
    g->nPlayers = nP;
    for (int i = 0; i < nP; i++) {
        Player *p = &g->players[i];
        Player old = saved[i];
        memset(p, 0, sizeof(*p));
        p->id    = old.id;
        p->color = old.color;
        memcpy(p->name, old.name, sizeof(p->name));
        p->is_bot   = old.is_bot;
        p->bot_diff = old.bot_diff;
        p->flags    = PF_ALIVE;
        p->hp       = 1;
        p->bombs_max = 1;
        p->power     = 1;
        p->speed     = 2;
        p->x16 = (int16_t)(SPAWN_TX[i] * TILE + TILE/2);
        p->y16 = (int16_t)(SPAWN_TY[i] * TILE + TILE/2);
    }
    push_event(g, EVT_MODE_CHANGE, mode, 0, 0, 0);
    g->phase = PHASE_PLAYING;
}

void game_tick(Game *g) {
    g->nEvents = 0;

    if (g->phase != PHASE_PLAYING) {
        g->tick++;
        if (g->phase == PHASE_LOBBY) {
            /* "Are we ready to start?" — every alive human ready, at least
             * one human, AND at least 2 total active slots (so the win
             * check has something to resolve). A lone human with no bots
             * can never win or lose, so we refuse to start instead of
             * stranding them in an unresolvable round. The client UI also
             * gates the READY button when the roster size is 1; this is
             * the server-side safety net. */
            int humans = 0, humans_ready = 0, active = 0;
            for (int i = 0; i < g->nPlayers; i++) {
                if (g->players[i].gone) continue;
                active++;
                if (g->players[i].is_bot) continue;
                humans++;
                if (g->players[i].ready) humans_ready++;
            }
            if (humans >= 1 && humans_ready == humans && active >= 2) {
                g->phase = PHASE_COUNTDOWN;
                /* 1.5-second countdown at 30 Hz — half the previous 3s hold
                 * so players are in the action faster. We piggy-back the
                 * match_end_timer slot (unused outside MATCH_END). The
                 * remaining whole-second count is broadcast as the second
                 * payload byte of PHASE_CHANGE so the client can render it. */
                g->match_end_timer = (uint8_t)((TICK_HZ * 3) / 2);
                push_event(g, EVT_PHASE_CHANGE, PHASE_COUNTDOWN, 2, 0, 0);
            }
        } else if (g->phase == PHASE_COUNTDOWN) {
            if (g->match_end_timer > 0) {
                uint8_t prev_secs = (uint8_t)((g->match_end_timer + TICK_HZ - 1) / TICK_HZ);
                g->match_end_timer--;
                uint8_t now_secs  = (uint8_t)((g->match_end_timer + TICK_HZ - 1) / TICK_HZ);
                if (now_secs != prev_secs && now_secs > 0) {
                    push_event(g, EVT_PHASE_CHANGE, PHASE_COUNTDOWN, now_secs, 0, 0);
                }
                if (g->match_end_timer == 0) {
                    /* Countdown done. start_new_round() sets phase=PLAYING and
                     * randomises the map fresh. NOTE: it wipes nEvents via
                     * memset, so push PHASE_CHANGE AFTER. */
                    start_new_round(g);
                    push_event(g, EVT_PHASE_CHANGE, PHASE_PLAYING, 0, 0, 0);
                }
            }
        } else if (g->phase == PHASE_ROUND_END) {
            if (g->round_end_timer > 0 && --g->round_end_timer == 0) {
                start_new_round(g);
                /* start_new_round memsets the Game, so push event AFTER. */
                push_event(g, EVT_PHASE_CHANGE, PHASE_PLAYING, 0, 0, 0);
            }
        } else if (g->phase == PHASE_MATCH_END) {
            if (g->match_end_timer > 0 && --g->match_end_timer == 0) {
                /* Back to lobby — players have to re-ready for the next
                 * match. Clear wins ladder and human ready flags.
                 *
                 * Also evict every bot. Without this, the post-match lobby
                 * keeps showing the previous match's bots and the user can
                 * click READY again as a soft "rematch" — but a player who
                 * thinks they're alone (because their teammates left, or
                 * because they only ever played solo-vs-AI) shouldn't be
                 * able to start a no-opponent round. Forcing a fresh bot
                 * setup makes the ready-gate's "you're alone" guard the
                 * single source of truth: lastRoster.length <= 1 → button
                 * disabled. Re-adding bots is a single LOBBY_CMD click. */
                memset(g->wins, 0, sizeof(g->wins));
                for (int i = 0; i < g->nPlayers; i++) {
                    if (!g->players[i].is_bot) {
                        g->players[i].ready = 0;
                    } else if (!g->players[i].gone) {
                        game_remove_slot(g, (uint8_t)i);
                    }
                }
                g->phase = PHASE_LOBBY;
                push_event(g, EVT_PHASE_CHANGE, PHASE_LOBBY, 0, 0, 0);
            }
        }
        return;
    }

    /* Mode overlays: battle-royale ring + legacy sudden-death walls. */
    modes_tick_overlay(g);

    /* Players: input → movement, bomb placement, abilities. */
    for (int i = 0; i < g->nPlayers; i++) {
        Player *p = &g->players[i];
        if (!(p->flags & PF_ALIVE)) {
            p->prev_input = p->input_bits;
            continue;
        }
        uint8_t in = p->input_bits;
        uint8_t prev = p->prev_input;
        int dx = 0, dy = 0;
        if (in & IN_LEFT)  dx = -1;
        if (in & IN_RIGHT) dx =  1;
        if (in & IN_UP)    dy = -1;
        if (in & IN_DOWN)  dy =  1;
        if (dx) try_move(g, p, dx, 0);
        if (dy) try_move(g, p, 0, dy);

        /* IN_BOMB is edge-triggered on the rising edge so a held button
         * doesn't stutter-place bombs every tick. */
        if ((in & IN_BOMB) && !(prev & IN_BOMB)) try_place_bomb(g, p);

        /* IN_ACTION: punch own adjacent bomb (PF_PUNCH) and/or burn a dash
         * (PF_DASH). Punch fires first so the dash doesn't strand the
         * player away from their bomb. */
        if ((in & IN_ACTION) && !(prev & IN_ACTION)) {
            try_punch(g, p);
            try_dash(g, p);
        }

        /* Tick down ability timers. */
        if (p->ghost_ticks > 0) {
            if (--p->ghost_ticks == 0) p->flags &= (uint8_t)~PF_GHOST;
        }
        if (p->dash_cooldown > 0) p->dash_cooldown--;
        p->prev_input = in;

        /* Pickup pickup on walk. */
        int tx = p->x16 / TILE, ty = p->y16 / TILE;
        int pi = pickup_at_tile(g, tx, ty);
        if (pi >= 0) {
            uint8_t kind = g->pickups[pi].kind;
            game_apply_pickup(g, p->id, kind);
            push_event(g, EVT_PICKUP_TAKEN, p->id, (uint8_t)tx, (uint8_t)ty, kind);
            g->pickups[pi] = g->pickups[--g->nPickups];
        }
    }

    /* Slide kicked / punched bombs *after* player movement so the player
     * never overlaps the bomb mid-frame. */
    slide_bombs(g);

    /* Bombs: advance fuses, detonate at 0. We iterate from the end so the
     * swap-remove in detonate_at() doesn't skip items. */
    for (int i = g->nBombs - 1; i >= 0; i--) {
        if (g->bombs[i].fuse > 0) g->bombs[i].fuse--;
    }
    for (int i = g->nBombs - 1; i >= 0 && i < g->nBombs; i--) {
        if (g->bombs[i].fuse == 0) {
            detonate_at(g, i);
            /* After detonate, swap-remove may have moved a fuse==0 bomb into
             * slot i — re-check that slot on the next iteration. */
            if (i < g->nBombs && g->bombs[i].fuse == 0) i++;
        }
    }

    /* Sudden-death shrink. Activates after SHRINK_GRACE_TICKS of stalled
     * round progress (replaces the old "declare draw" path). Once running,
     * eats one cell every SHRINK_INTERVAL_TICKS — this *will* eventually
     * kill everyone if nobody bombs anyone, but typically forces the
     * remaining players together fast enough that a real kill resolves
     * the round before that point. Must run BEFORE the win check so any
     * shrink-induced death this tick is counted in `alive`. */
    drive_shrink(g);

    /* Win check. */
    int alive = 0, last = -1, active = 0;
    for (int i = 0; i < g->nPlayers; i++) {
        if (g->players[i].gone) continue;
        active++;
        if (g->players[i].flags & PF_ALIVE) { alive++; last = i; }
    }
    if (active >= 2 && alive <= 1) {
        uint8_t winner = (alive == 1 && last >= 0) ? (uint8_t)last : 0xFF;
        if (winner != 0xFF) g->wins[winner]++;
        push_event(g, EVT_ROUND_END, winner, 0, 0, 0);

        uint8_t target = game_target_wins(g);
        if (winner != 0xFF && g->wins[winner] >= target) {
            /* Match end: hold the screen for 8 s. Client schedules its MVP
             * card 2.5 s after ROUND_END (to let the confetti play first)
             * and the card itself runs for 4 s, so we need at least 6.5 s
             * of MATCH_END phase to give it room — 8 s leaves margin and
             * matches the longer post-match hold the user expects after a
             * full best-of-N. After that the timer falls through to
             * PHASE_LOBBY and the client triggers a fresh-lobby reload. */
            push_event(g, EVT_MODE_CHANGE, g->mode, 0, 0, 0);
            push_event(g, EVT_PHASE_CHANGE, PHASE_MATCH_END, 8, 0, 0);
            g->phase = PHASE_MATCH_END;
            g->match_end_timer = (uint8_t)(TICK_HZ * 8);
        } else {
            /* Inter-round breather: 10 s of ROUND_END (was 3 s). Gives
             * players time to read the MVP card and reset between bouts
             * before the next round + shrink cycle kicks in. */
            push_event(g, EVT_PHASE_CHANGE, PHASE_ROUND_END, 10, 0, 0);
            g->phase = PHASE_ROUND_END;
            g->round_end_timer = (uint8_t)(TICK_HZ * 10);
        }
    }

    g->tick++;
}
