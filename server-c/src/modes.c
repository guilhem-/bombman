/*
 * Mode configuration table + per-tick overlays.
 *
 * The shrink ring (battle royale) converts one concentric ring of tiles per
 * `shrink_step_ticks` into TK_WALL, killing anyone caught inside. Legacy's
 * sudden death drops walls inward from the edges every 30 ticks once we're
 * past the 90 s mark. Both overlays use the game's existing xorshift32 RNG
 * (deterministic from `seed`) so demos replay byte-for-byte.
 */
#include "modes.h"

#include <string.h>

const ModeCfg MODE_CFG[4] = {
    [MODE_CLASSIC] = {
        .target_wins       = 3,
        .shrink            = false,
        .shrink_start_tick = 0,
        .shrink_step_ticks = 0,
        .pickup_mask       = PM_CLASSIC,
        .friendly_fire     = false,
        .sudden_death      = false,
        .wild_pickups      = false,
    },
    [MODE_BATTLE_ROYALE] = {
        .target_wins       = 5,
        .shrink            = true,
        .shrink_start_tick = 600,  /* 20 s — the ring IS the pressure, don't hide it */
        .shrink_step_ticks = 120,  /* one ring every 4 s */
        .pickup_mask       = PM_CLASSIC,
        .friendly_fire     = true,
        .sudden_death      = false,
        .wild_pickups      = false,
    },
    [MODE_LEGACY] = {
        .target_wins       = 3,
        .shrink            = false,
        .shrink_start_tick = 0,
        .shrink_step_ticks = 0,
        .pickup_mask       = PM_LEGACY,
        .friendly_fire     = false,
        .sudden_death      = true,
        .wild_pickups      = false,
    },
    [MODE_FUN] = {
        .target_wins       = 5,
        .shrink            = false,
        .shrink_start_tick = 0,
        .shrink_step_ticks = 0,
        .pickup_mask       = PM_ALL,
        .friendly_fire     = true,
        .sudden_death      = false,
        .wild_pickups      = true,
    },
};

/* Same xorshift32 as game.c; reproduced here to avoid a static-symbol leak
 * between translation units. Walks `*s` in place. */
static uint32_t xs32(uint32_t *s) {
    uint32_t x = *s;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *s = x ? x : 0x12345678u;
    return *s;
}

uint8_t modes_pick_kind(uint8_t mode, uint32_t *rng) {
    if (mode >= 4) return PK_NONE;
    uint16_t mask = MODE_CFG[mode].pickup_mask;
    /* FUN's wild_pickups already folds LINE_BOMB/DASH/GHOST into the mask,
     * but make it explicit so callers that synthesise new modes get the
     * same fun-bag without rebuilding MODE_CFG. */
    if (MODE_CFG[mode].wild_pickups) {
        mask |= PM_LINE_BOMB | PM_DASH | PM_GHOST;
    }
    if (mask == 0) return PK_NONE;

    /* Reservoir-sample one set bit so each enabled kind has equal weight
     * regardless of bitmask density. */
    uint8_t pick = PK_NONE;
    uint8_t seen = 0;
    for (uint8_t k = PK_FIRE; k <= PK_DASH; k++) {
        if (mask & (1u << k)) {
            seen++;
            if ((xs32(rng) % seen) == 0) pick = k;
        }
    }
    return pick;
}

/* Convert a tile to wall and kill anyone standing on it. Mirrors game.c's
 * set_tile/mark_dirty contract so STATE picks up the change next emit. */
static void lavafy_tile(Game *g, int tx, int ty) {
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return;
    int idx = ty * MAP_W + tx;
    if (g->tiles[idx] != TK_WALL) {
        g->tiles[idx] = TK_WALL;
        if (g->dirty_lo == g->dirty_hi) {
            g->dirty_lo = (uint16_t)idx;
            g->dirty_hi = (uint16_t)(idx + 1);
        } else {
            if ((uint16_t)idx < g->dirty_lo) g->dirty_lo = (uint16_t)idx;
            if ((uint16_t)(idx + 1) > g->dirty_hi) g->dirty_hi = (uint16_t)(idx + 1);
        }
    }
    /* Anyone caught inside dies instantly. */
    for (int i = 0; i < g->nPlayers; i++) {
        Player *p = &g->players[i];
        if (!(p->flags & PF_ALIVE)) continue;
        int px = p->x16 / TILE, py = p->y16 / TILE;
        if (px == tx && py == ty) {
            p->hp = 0;
            p->flags &= (uint8_t)~PF_ALIVE;
            if (g->nEvents < MAX_EVENTS) {
                Event *e = &g->events[g->nEvents++];
                e->kind = EVT_KILL;
                e->a = 0xFF;
                e->b = p->id;
                e->c = e->d = 0;
            }
        }
    }
}

static void apply_shrink(Game *g, const ModeCfg *cfg) {
    if (g->tick < cfg->shrink_start_tick) return;
    uint16_t since = (uint16_t)(g->tick - cfg->shrink_start_tick);
    /* Step on the boundary tick. last_shrink_tick guards against double-firing
     * when the boundary coincides with phase transitions. */
    if (cfg->shrink_step_ticks == 0) return;
    if ((since % cfg->shrink_step_ticks) != 0) return;
    if (g->last_shrink_tick == g->tick) return;
    g->last_shrink_tick = g->tick;

    uint8_t ring = g->shrink_ring;
    /* Cap at half the smaller dimension — past that the arena is gone. */
    uint8_t max_ring = (MAP_W < MAP_H ? MAP_W : MAP_H) / 2;
    if (ring >= max_ring) return;

    int x0 = ring;
    int y0 = ring;
    int x1 = MAP_W - 1 - ring;
    int y1 = MAP_H - 1 - ring;
    for (int x = x0; x <= x1; x++) {
        lavafy_tile(g, x, y0);
        lavafy_tile(g, x, y1);
    }
    for (int y = y0 + 1; y < y1; y++) {
        lavafy_tile(g, x0, y);
        lavafy_tile(g, x1, y);
    }
    g->shrink_ring = (uint8_t)(ring + 1);
}

static void apply_sudden_death(Game *g) {
    /* Sudden death at 90 s (2700 ticks), one ring every 30 ticks (1 s). */
    if (g->tick < 2700) return;
    uint16_t since = (uint16_t)(g->tick - 2700);
    if ((since % 30) != 0) return;
    if (g->last_shrink_tick == g->tick) return;
    g->last_shrink_tick = g->tick;

    uint8_t ring = g->shrink_ring;
    uint8_t max_ring = (MAP_W < MAP_H ? MAP_W : MAP_H) / 2;
    if (ring >= max_ring) return;

    int x0 = ring;
    int y0 = ring;
    int x1 = MAP_W - 1 - ring;
    int y1 = MAP_H - 1 - ring;
    for (int x = x0; x <= x1; x++) {
        lavafy_tile(g, x, y0);
        lavafy_tile(g, x, y1);
    }
    for (int y = y0 + 1; y < y1; y++) {
        lavafy_tile(g, x0, y);
        lavafy_tile(g, x1, y);
    }
    g->shrink_ring = (uint8_t)(ring + 1);
}

void modes_tick_overlay(Game *g) {
    if (g->mode >= 4) return;
    const ModeCfg *cfg = &MODE_CFG[g->mode];
    if (cfg->shrink)       apply_shrink(g, cfg);
    if (cfg->sudden_death) apply_sudden_death(g);
}
