/*
 * bombman bot AI — server-side virtual players.
 *
 * Each tick we build a danger map from active bombs (flood blast tiles up
 * to walls/bricks, tagged with the minimum remaining fuse), then either:
 *   1. flee to the nearest safe tile if we're standing on (or about to step
 *      into) a doomed one, or
 *   2. pursue a goal (random walk / nearest brick / nearest enemy) and drop
 *      a bomb when adjacent to a useful target IF we can still verify a
 *      safe retreat after the placement.
 *
 * No malloc, no floats, BFS workspace lives in module-static arrays.
 */
#include "bot.h"

#include <stdbool.h>
#include <string.h>

#include "game.h"

/* ---- map indexing helpers ------------------------------------------- */

#define MAP_N (MAP_W * MAP_H)
#define IDX(tx, ty) ((ty) * MAP_W + (tx))

/* Danger map: per tile, the minimum fuse-ticks remaining until a flame
 * arrives. 255 = safe. */
static uint8_t s_danger[MAP_N];

/* BFS scratch — distance from "from" tile, and a FIFO queue of tile
 * indices. Re-zeroed at the start of each BFS. */
static uint8_t  s_bfs_dist[MAP_N];
static uint16_t s_bfs_queue[MAP_N];
static uint8_t  s_bfs_dir[MAP_N];     /* direction taken to reach this tile from start (0..3, 255=start) */

/* Direction order matches IN_UP/DOWN/LEFT/RIGHT bits. */
static const int DX[4] = {  0,  0, -1, +1 };
static const int DY[4] = { -1, +1,  0,  0 };
static const uint8_t DIR_BIT[4] = { IN_UP, IN_DOWN, IN_LEFT, IN_RIGHT };

/* Small deterministic PRNG so bots don't all behave identically and we
 * don't perturb the game's own RNG stream (which the wire seed depends on). */
static uint32_t s_botrng = 0xB07B07u;
static uint32_t bot_rand(void) {
    uint32_t x = s_botrng;
    x ^= x << 13; x ^= x >> 17; x ^= x << 5;
    s_botrng = x ? x : 0xB07B07u;
    return s_botrng;
}

/* ---- tile predicates ------------------------------------------------- */

static bool tile_solid_kind(uint8_t t) {
    return t == TK_WALL || t == TK_BRICK || t == TK_RUBBLE;
}

static int bomb_index_at(const Game *g, int tx, int ty) {
    for (int i = 0; i < g->nBombs; i++) {
        if (g->bombs[i].x16 / TILE == tx && g->bombs[i].y16 / TILE == ty) return i;
    }
    return -1;
}

/* Walkable for movement purposes: empty tile with no bomb on it.
 * The "own_tx/ty" override lets us still consider our own current tile
 * walkable even if a bomb is sitting there (we just placed it). */
static bool walkable(const Game *g, int tx, int ty, int own_tx, int own_ty) {
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return false;
    uint8_t t = g->tiles[IDX(tx, ty)];
    if (tile_solid_kind(t)) return false;
    if (tx == own_tx && ty == own_ty) return true;
    return bomb_index_at(g, tx, ty) < 0;
}

/* Breakable tile (for goal-seeking by medium bots). */
static bool is_brick(const Game *g, int tx, int ty) {
    if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) return false;
    return g->tiles[IDX(tx, ty)] == TK_BRICK;
}

/* ---- danger map ----------------------------------------------------- */

/* Compute s_danger[] = min remaining fuse over all bombs that will burn
 * this tile. Blast for a bomb propagates outward up to `power` tiles in
 * each of the four cardinal directions, stopping at WALL or BRICK (the
 * brick tile itself still counts as scorched on the brick's own tile but
 * the wave doesn't go past it). */
static void build_danger_map(const Game *g) {
    memset(s_danger, 0xFF, sizeof(s_danger));
    for (int i = 0; i < g->nBombs; i++) {
        const Bomb *b = &g->bombs[i];
        int tx = b->x16 / TILE;
        int ty = b->y16 / TILE;
        uint8_t fuse = b->fuse;
        if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) continue;
        /* Centre tile. */
        if (s_danger[IDX(tx, ty)] > fuse) s_danger[IDX(tx, ty)] = fuse;
        /* Four arms. */
        for (int d = 0; d < 4; d++) {
            for (int r = 1; r <= b->power; r++) {
                int nx = tx + DX[d] * r;
                int ny = ty + DY[d] * r;
                if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) break;
                uint8_t t = g->tiles[IDX(nx, ny)];
                if (t == TK_WALL) break;
                if (s_danger[IDX(nx, ny)] > fuse) s_danger[IDX(nx, ny)] = fuse;
                if (t == TK_BRICK || t == TK_RUBBLE) break;
            }
        }
    }
}

/* Same as build_danger_map but additionally folds in a hypothetical bomb
 * placed at (htx,hty) with given power and a fresh fuse. Used to verify
 * "if I drop a bomb here, can I still escape?". */
static void build_danger_map_with_hypothetical(const Game *g,
                                               int htx, int hty,
                                               uint8_t hpower,
                                               uint8_t hfuse)
{
    build_danger_map(g);
    if (htx < 0 || hty < 0 || htx >= MAP_W || hty >= MAP_H) return;
    if (s_danger[IDX(htx, hty)] > hfuse) s_danger[IDX(htx, hty)] = hfuse;
    for (int d = 0; d < 4; d++) {
        for (int r = 1; r <= hpower; r++) {
            int nx = htx + DX[d] * r;
            int ny = hty + DY[d] * r;
            if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) break;
            uint8_t t = g->tiles[IDX(nx, ny)];
            if (t == TK_WALL) break;
            if (s_danger[IDX(nx, ny)] > hfuse) s_danger[IDX(nx, ny)] = hfuse;
            if (t == TK_BRICK || t == TK_RUBBLE) break;
        }
    }
}

/* ---- BFS ------------------------------------------------------------- */

/* BFS from (sx,sy) over walkable tiles. Fills s_bfs_dist (255=unreached)
 * and s_bfs_dir (255=start, else the cardinal step taken to reach the tile
 * from the start). The "own" tile (start tile, possibly with our own bomb)
 * is always treated as walkable. */
static void bfs_from(const Game *g, int sx, int sy) {
    memset(s_bfs_dist, 0xFF, sizeof(s_bfs_dist));
    memset(s_bfs_dir,  0xFF, sizeof(s_bfs_dir));
    if (sx < 0 || sy < 0 || sx >= MAP_W || sy >= MAP_H) return;
    int head = 0, tail = 0;
    s_bfs_dist[IDX(sx, sy)] = 0;
    s_bfs_queue[tail++] = (uint16_t)IDX(sx, sy);
    while (head < tail) {
        uint16_t cur = s_bfs_queue[head++];
        int cx = cur % MAP_W;
        int cy = cur / MAP_W;
        uint8_t cd = s_bfs_dist[cur];
        for (int d = 0; d < 4; d++) {
            int nx = cx + DX[d];
            int ny = cy + DY[d];
            if (!walkable(g, nx, ny, sx, sy)) continue;
            uint16_t ni = (uint16_t)IDX(nx, ny);
            if (s_bfs_dist[ni] != 0xFF) continue;
            s_bfs_dist[ni] = (uint8_t)(cd + 1);
            /* Record the first-step direction from the start: if we're a
             * neighbour of the start we record our own arrival direction,
             * otherwise we inherit. */
            s_bfs_dir[ni] = (cd == 0) ? (uint8_t)d : s_bfs_dir[cur];
            if (tail < MAP_N) s_bfs_queue[tail++] = ni;
        }
    }
}

/* Find the closest tile satisfying `pred` (an index test against s_danger
 * == 255 etc.). Returns the chosen tile index in *out_idx, or -1. */
static int bfs_nearest_safe(int *out_idx) {
    int best = -1;
    uint8_t best_dist = 0xFF;
    for (int i = 0; i < MAP_N; i++) {
        if (s_bfs_dist[i] == 0xFF) continue;
        if (s_danger[i] != 0xFF) continue;
        if (s_bfs_dist[i] < best_dist) {
            best_dist = s_bfs_dist[i];
            best = i;
        }
    }
    if (best >= 0 && out_idx) *out_idx = best;
    return best;
}

/* Closest tile with a brick neighbour (i.e. a tile we can stand on AND
 * have a brick orthogonally adjacent). Returns tile index or -1. */
static int bfs_nearest_adjacent_to_brick(const Game *g) {
    int best = -1;
    uint8_t best_dist = 0xFF;
    for (int i = 0; i < MAP_N; i++) {
        if (s_bfs_dist[i] == 0xFF) continue;
        int x = i % MAP_W, y = i / MAP_W;
        bool touches = false;
        for (int d = 0; d < 4; d++) {
            if (is_brick(g, x + DX[d], y + DY[d])) { touches = true; break; }
        }
        if (!touches) continue;
        if (s_bfs_dist[i] < best_dist) {
            best_dist = s_bfs_dist[i];
            best = i;
        }
    }
    return best;
}

/* Closest reachable tile occupied by a living enemy player. */
static int bfs_nearest_enemy_tile(const Game *g, uint8_t self_pid) {
    int best = -1;
    uint8_t best_dist = 0xFF;
    for (int i = 0; i < g->nPlayers; i++) {
        const Player *p = &g->players[i];
        if (i == self_pid) continue;
        if (!(p->flags & PF_ALIVE)) continue;
        int tx = p->x16 / TILE, ty = p->y16 / TILE;
        if (tx < 0 || ty < 0 || tx >= MAP_W || ty >= MAP_H) continue;
        uint8_t d = s_bfs_dist[IDX(tx, ty)];
        if (d == 0xFF) continue;
        if (d < best_dist) { best_dist = d; best = IDX(tx, ty); }
    }
    return best;
}

/* ---- escape simulation: BFS that respects danger ---------------------- */

/* After dropping a hypothetical bomb at (sx,sy), simulate an escape:
 * BFS outward over walkable tiles, tracking elapsed ticks. A tile is a
 * valid sanctuary if its s_danger value (with the hypothetical bomb folded
 * in) is strictly greater than the BFS distance to reach it — i.e. we
 * arrive before the flame does. Returns true if any sanctuary exists. */
static bool can_escape_after_bomb(const Game *g, int sx, int sy) {
    /* Standard BFS but with our own current tile treated as walkable. */
    memset(s_bfs_dist, 0xFF, sizeof(s_bfs_dist));
    if (sx < 0 || sy < 0 || sx >= MAP_W || sy >= MAP_H) return false;
    int head = 0, tail = 0;
    s_bfs_dist[IDX(sx, sy)] = 0;
    s_bfs_queue[tail++] = (uint16_t)IDX(sx, sy);
    while (head < tail) {
        uint16_t cur = s_bfs_queue[head++];
        int cx = cur % MAP_W;
        int cy = cur / MAP_W;
        uint8_t cd = s_bfs_dist[cur];
        /* Sanctuary check on this tile (must not be the bomb tile itself). */
        if (!(cx == sx && cy == sy) && s_danger[cur] == 0xFF) {
            return true;
        }
        if (cd >= BOMB_FUSE_TICKS) continue;
        for (int d = 0; d < 4; d++) {
            int nx = cx + DX[d];
            int ny = cy + DY[d];
            if (!walkable(g, nx, ny, sx, sy)) continue;
            uint16_t ni = (uint16_t)IDX(nx, ny);
            if (s_bfs_dist[ni] != 0xFF) continue;
            s_bfs_dist[ni] = (uint8_t)(cd + 1);
            if (tail < MAP_N) s_bfs_queue[tail++] = ni;
        }
    }
    return false;
}

/* ---- public API ----------------------------------------------------- */

static const char *BOT_NAMES[8] = {
    "Boom", "Fuse", "Spark", "Blaze", "Smoke", "Char", "Frag", "Crisp"
};

/* Resolve a difficulty preference (0..3, or 4=random) into an effective
 * 0..3 level. Random uses the bot RNG so it's deterministic for a given
 * seed but feels chaotic to the player. */
uint8_t bot_resolve_diff(uint8_t pref) {
    if (pref < 4) return pref;
    return (uint8_t)(bot_rand() % 4u);
}

void bot_init(Game *g, uint8_t pid, uint8_t difficulty_pref) {
    if (pid >= g->nPlayers) return;
    Player *p = &g->players[pid];
    p->is_bot        = 1;
    /* Cap at 4 (random). Anything higher gets demoted to expert so a buggy
     * caller can't crash the resolver or smuggle an undefined tier through. */
    uint8_t pref     = (uint8_t)(difficulty_pref > 4 ? 2 : difficulty_pref);
    p->bot_diff_pref = pref;
    p->bot_diff      = bot_resolve_diff(pref);
    p->bot_cooldown  = 0;
    p->bot_cached_in = 0;
    p->bot_last_tile_idx = 0xFFFF;  /* sentinel — first tick will set this */
    p->bot_idle_ticks    = 0;
    /* Themed name; safe because BOT_NAMES entries are <= 5 chars. */
    const char *nm = BOT_NAMES[pid & 7];
    size_t n = 0;
    while (n + 1 < sizeof(p->name) && nm[n]) { p->name[n] = nm[n]; n++; }
    p->name[n] = '\0';
}

bool bot_is_bot(const Game *g, uint8_t pid) {
    if (pid >= g->nPlayers) return false;
    return g->players[pid].is_bot != 0;
}

void bot_tick(Game *g, uint8_t pid) {
    if (pid >= g->nPlayers) return;
    Player *p = &g->players[pid];
    if (!p->is_bot) return;
    if (!(p->flags & PF_ALIVE)) {
        game_set_input(g, pid, 0);
        p->bot_idle_ticks = 0;
        p->bot_last_tile_idx = 0xFFFF;
        return;
    }
    if (g->phase != PHASE_PLAYING) {
        game_set_input(g, pid, 0);
        p->bot_idle_ticks = 0;
        p->bot_last_tile_idx = 0xFFFF;
        return;
    }

    int my_tx = p->x16 / TILE;
    int my_ty = p->y16 / TILE;

    /* Anti-freeze tracking. Compare current tile to the one recorded at the
     * last tick: if it changed, reset the idle counter; otherwise count up.
     * Done BEFORE the reaction-latency early return so a bot caught in a
     * latency loop with stale "don't move" cached input still notices the
     * stall — at the threshold we drop the cooldown so the full decision
     * loop re-runs and the watchdog at the bottom can inject a wiggle. */
    {
        uint16_t cur_idx = (uint16_t)(my_ty * MAP_W + my_tx);
        if (cur_idx == p->bot_last_tile_idx) {
            if (p->bot_idle_ticks < 255) p->bot_idle_ticks++;
        } else {
            p->bot_last_tile_idx = cur_idx;
            p->bot_idle_ticks = 0;
        }
    }
    /* 45 ticks = 1.5 s. At/above the threshold, bypass the latency cache so
     * the bot gets a fresh decision (and a guaranteed wiggle at the end of
     * this function) instead of replaying the same idle input. */
    const uint8_t STUCK_TICKS = (uint8_t)(TICK_HZ * 3 / 2);
    if (p->bot_idle_ticks >= STUCK_TICKS) {
        p->bot_cooldown = 0;
    }

    /* Reaction-delay: replay cached decision until the cooldown elapses.
     * Difficulty 0 (easy) → 6 tick latency, med → 3, hard/elite → 0. */
    if (p->bot_cooldown > 0) {
        p->bot_cooldown--;
        game_set_input(g, pid, p->bot_cached_in);
        return;
    }

    build_danger_map(g);

    /* Imperfection knob: easy ignores danger 30% of the time, med 5%, hard
     * never. When ignoring, the bot proceeds as if the danger map were
     * empty — wandering or rushing without flinching. */
    bool ignore_danger = false;
    {
        uint32_t r = bot_rand() % 100u;
        if (p->bot_diff == 0 && r < 30u) ignore_danger = true;
        else if (p->bot_diff == 1 && r < 5u) ignore_danger = true;
    }
    if (ignore_danger) {
        memset(s_danger, 0xFF, sizeof(s_danger));
    }

    uint8_t in_bits = 0;

    /* Step 1: BFS from current position over walkable tiles, used for
     * both flee and goal-pursuit. */
    bfs_from(g, my_tx, my_ty);

    uint8_t my_danger = s_danger[IDX(my_tx, my_ty)];
    bool in_danger = (my_danger != 0xFF);

    if (in_danger) {
        /* Find nearest safe tile and step toward it. */
        int safe_idx = bfs_nearest_safe(NULL);
        if (safe_idx >= 0) {
            uint8_t d = s_bfs_dir[safe_idx];
            if (d < 4) in_bits |= DIR_BIT[d];
        } else {
            /* No reachable safe tile. Take ANY step — the BFS will not have
             * recorded a direction if the only "safe" was the start itself,
             * so try the lowest-danger reachable neighbour as a last resort. */
            uint8_t best_d = 0xFF;
            uint8_t best_score = 0;
            for (int d = 0; d < 4; d++) {
                int nx = my_tx + DX[d], ny = my_ty + DY[d];
                if (!walkable(g, nx, ny, my_tx, my_ty)) continue;
                uint8_t danger = s_danger[IDX(nx, ny)];
                /* prefer higher fuse-remaining (= more time, less risk) */
                uint8_t score = (danger == 0xFF) ? 0xFF : danger;
                if (best_d == 0xFF || score > best_score) {
                    best_d = (uint8_t)d;
                    best_score = score;
                }
            }
            if (best_d != 0xFF) in_bits |= DIR_BIT[best_d];
        }
    } else {
        /* Step 2: goal pursuit. */
        int goal_idx = -1;
        if (p->bot_diff == 0) {
            /* Stupid: random walk with no goal — pick a random reachable
             * neighbour. Bomb placement (below) also fires for level 0 but
             * with random odds and NO escape check, so the bot will sometimes
             * blow itself up. That's the point: "stupid" feels like a real
             * opponent that's just dumb, not a punching bag. */
            uint8_t dirs[4];
            uint8_t n_dirs = 0;
            for (int d = 0; d < 4; d++) {
                int nx = my_tx + DX[d], ny = my_ty + DY[d];
                if (!walkable(g, nx, ny, my_tx, my_ty)) continue;
                if (s_danger[IDX(nx, ny)] != 0xFF) continue;
                dirs[n_dirs++] = (uint8_t)d;
            }
            if (n_dirs > 0) {
                in_bits |= DIR_BIT[dirs[bot_rand() % n_dirs]];
            }
        } else if (p->bot_diff == 1) {
            /* Medium: head for nearest tile adjacent to a brick. Fallback to
             * enemy pursuit when no bricks remain (otherwise two average bots
             * on a brick-empty map stand still forever and the round never
             * ends — round-end requires alive <= 1, which needs kills). */
            goal_idx = bfs_nearest_adjacent_to_brick(g);
            if (goal_idx < 0) goal_idx = bfs_nearest_enemy_tile(g, pid);
        } else {
            /* Hard + Elite: head for nearest enemy. Fallback to bricks if
             * no enemy is reachable through the current empty corridors
             * (i.e. we need to break a wall first). Elite's edge over Hard
             * lives in the bomb-decision block below, not the pursuit. */
            goal_idx = bfs_nearest_enemy_tile(g, pid);
            if (goal_idx < 0) goal_idx = bfs_nearest_adjacent_to_brick(g);
        }
        if (goal_idx >= 0 && goal_idx != IDX(my_tx, my_ty)) {
            uint8_t d = s_bfs_dir[goal_idx];
            if (d < 4) {
                /* Only commit to a step that won't lead into a danger
                 * tile (unless we're being reckless). */
                int nx = my_tx + DX[d], ny = my_ty + DY[d];
                if (s_danger[IDX(nx, ny)] == 0xFF) {
                    in_bits |= DIR_BIT[d];
                }
            }
        } else if (p->bot_diff > 0) {
            /* No goal found — happens when bricks are gone AND no enemy is
             * reachable through current corridors. Take a random walk so we
             * don't freeze on the spot; a side-effect is that two surviving
             * average bots will keep moving and eventually cross paths or
             * bomb each other. */
            uint8_t dirs[4];
            uint8_t n_dirs = 0;
            for (int d = 0; d < 4; d++) {
                int nx = my_tx + DX[d], ny = my_ty + DY[d];
                if (!walkable(g, nx, ny, my_tx, my_ty)) continue;
                if (s_danger[IDX(nx, ny)] != 0xFF) continue;
                dirs[n_dirs++] = (uint8_t)d;
            }
            if (n_dirs > 0) in_bits |= DIR_BIT[dirs[bot_rand() % n_dirs]];
        }

        /* Step 3: bomb placement.
         *
         * Conditions:
         *  - medium: adjacent to a brick.
         *  - hard:   adjacent to a brick, OR within `power+1` Manhattan of
         *            a living enemy on the same row/column with a clear
         *            line (so the bomb can actually reach them).
         *
         * Average + Expert: a safe retreat must exist (verified via simulated
         * BFS against the augmented danger map).
         * Stupid: drops bombs randomly with no escape proof — sometimes
         * suicides, sometimes wins by luck. Feels like a real but dumb foe.
         */
        if (p->bombs_active < p->bombs_max) {
            bool wants_bomb = false;
            bool skip_escape_check = false;
            if (p->bot_diff == 0) {
                /* ~3% chance per tick to drop a bomb wherever we are. With
                 * a 6-tick reaction-latency that's roughly one attempt every
                 * ~6 s of bot wallclock — chaotic but not constant. */
                if ((bot_rand() % 100u) < 3u) {
                    wants_bomb = true;
                    skip_escape_check = true;
                }
            } else {
                /* Adjacent brick? Average + Expert. */
                for (int d = 0; d < 4; d++) {
                    if (is_brick(g, my_tx + DX[d], my_ty + DY[d])) {
                        wants_bomb = true;
                        break;
                    }
                }
            }
            /* Hard + Elite: check enemy in line of sight. */
            if (!wants_bomb && p->bot_diff >= 2) {
                for (int i = 0; i < g->nPlayers; i++) {
                    if (i == pid) continue;
                    const Player *q = &g->players[i];
                    if (!(q->flags & PF_ALIVE)) continue;
                    int qx = q->x16 / TILE, qy = q->y16 / TILE;
                    if (qx == my_tx) {
                        int dy = qy - my_ty;
                        int ady = dy < 0 ? -dy : dy;
                        if (ady <= p->power) {
                            /* Clear line? */
                            bool clear = true;
                            int step = dy > 0 ? 1 : -1;
                            for (int r = 1; r < ady; r++) {
                                if (tile_solid_kind(g->tiles[IDX(my_tx, my_ty + r * step)])) {
                                    clear = false; break;
                                }
                            }
                            if (clear) { wants_bomb = true; break; }
                        }
                    } else if (qy == my_ty) {
                        int dx = qx - my_tx;
                        int adx = dx < 0 ? -dx : dx;
                        if (adx <= p->power) {
                            bool clear = true;
                            int step = dx > 0 ? 1 : -1;
                            for (int r = 1; r < adx; r++) {
                                if (tile_solid_kind(g->tiles[IDX(my_tx + r * step, my_ty)])) {
                                    clear = false; break;
                                }
                            }
                            if (clear) { wants_bomb = true; break; }
                        }
                    }
                }
            }

            /* Elite: aggressive trap-bombing. Drops a bomb whenever an enemy
             * is reachable in BFS distance <= power+1, regardless of line of
             * sight. The bomb breaks the intervening brick AND threatens the
             * enemy's nearby cells, forcing them to commit to a retreat
             * direction before we've even arrived. Still gated by the escape
             * check below, so it won't bomb in a corridor it can't leave. */
            if (!wants_bomb && p->bot_diff >= 3) {
                int enemy_idx = bfs_nearest_enemy_tile(g, pid);
                if (enemy_idx >= 0) {
                    uint8_t edist = s_bfs_dist[enemy_idx];
                    if (edist != 0xFF && edist <= (uint8_t)(p->power + 1)) {
                        wants_bomb = true;
                    }
                }
            }

            if (wants_bomb) {
                if (skip_escape_check) {
                    in_bits |= IN_BOMB;
                } else {
                    /* Simulate: with the hypothetical bomb included, can we
                     * still reach a safe tile in time? */
                    build_danger_map_with_hypothetical(g, my_tx, my_ty,
                                                       p->power, BOMB_FUSE_TICKS);
                    if (can_escape_after_bomb(g, my_tx, my_ty)) {
                        in_bits |= IN_BOMB;
                    }
                }
                /* Restore plain danger map for any future use this tick. */
                if (!skip_escape_check) build_danger_map(g);
            }
        }
    }

    /* Anti-freeze last-resort wiggle. If we've been on the same tile for
     * >= 1.5 s AND the decision above did not produce a movement bit, pick
     * a random walkable neighbour to break the stall. Without this a bot
     * whose BFS goal is unreachable (e.g. all enemies are walled off and
     * no bricks remain) sometimes settles into a no-op tick and never
     * moves again — looks like the bot crashed to the player. */
    if (p->bot_idle_ticks >= STUCK_TICKS
        && !(in_bits & (IN_UP | IN_DOWN | IN_LEFT | IN_RIGHT))) {
        uint8_t dirs[4]; uint8_t n_dirs = 0;
        for (int d = 0; d < 4; d++) {
            int nx = my_tx + DX[d], ny = my_ty + DY[d];
            if (!walkable(g, nx, ny, my_tx, my_ty)) continue;
            dirs[n_dirs++] = (uint8_t)d;
        }
        if (n_dirs > 0) {
            in_bits |= DIR_BIT[dirs[bot_rand() % n_dirs]];
        } else {
            /* No walkable neighbour at all — boxed in by walls/bombs. Drop
             * a bomb if any neighbour is a brick we can break our way out
             * through; nothing else can possibly help. */
            for (int d = 0; d < 4; d++) {
                if (is_brick(g, my_tx + DX[d], my_ty + DY[d])) {
                    if (p->bombs_active < p->bombs_max) in_bits |= IN_BOMB;
                    break;
                }
            }
        }
    }

    /* Cache + reaction-delay. Elite shares Expert's 0-tick latency — its
     * edge comes from the trap-bomb decision, not raw reflex speed. */
    uint8_t latency = 0;
    if (p->bot_diff == 0) latency = 6;
    else if (p->bot_diff == 1) latency = 3;
    p->bot_cached_in = in_bits;
    p->bot_cooldown = latency;
    game_set_input(g, pid, in_bits);
}
