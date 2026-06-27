/*
 * bombman wire-protocol encoders & decoders. Strict little-endian, all
 * memcpy (never pointer-cast) so this stays correct on any host.
 */
#include "proto.h"

#include <string.h>

static inline void put_u8(uint8_t *p, size_t *o, uint8_t v) {
    p[(*o)++] = v;
}
static inline void put_u16(uint8_t *p, size_t *o, uint16_t v) {
    uint8_t b[2] = { (uint8_t)v, (uint8_t)(v >> 8) };
    memcpy(p + *o, b, 2); *o += 2;
}
static inline void put_i16(uint8_t *p, size_t *o, int16_t v) {
    put_u16(p, o, (uint16_t)v);
}

/* RLE encode src[off..off+len) into out at *o. Returns bytes written. */
static size_t rle_encode(const uint8_t *src, size_t off, size_t len,
                         uint8_t *out, size_t *o) {
    size_t start = *o;
    size_t i = 0;
    while (i < len) {
        uint8_t v = src[off + i];
        size_t run = 1;
        while (i + run < len && src[off + i + run] == v && run < 255) run++;
        out[(*o)++] = (uint8_t)run;
        out[(*o)++] = v;
        i += run;
    }
    return *o - start;
}

size_t proto_welcome(uint8_t pid, uint8_t tick_hz, uint8_t map_w, uint8_t map_h,
                     uint16_t seed, uint8_t *out) {
    size_t o = 0;
    put_u8(out, &o, OP_WELCOME);
    put_u8(out, &o, pid);
    put_u8(out, &o, tick_hz);
    put_u8(out, &o, map_w);
    put_u8(out, &o, map_h);
    put_u16(out, &o, seed);
    return o;
}

size_t proto_state(Game *g, uint8_t *out) {
    size_t o = 0;
    put_u8(out, &o, OP_STATE);
    put_u16(out, &o, g->tick);

    /* Filter gone players from the STATE wire array — clients render strictly
     * from this list, and we don't want a "ghost" lingering at spawn. */
    size_t np_off = o;
    put_u8(out, &o, 0);
    uint8_t np = 0;
    for (int i = 0; i < g->nPlayers; i++) {
        const Player *p = &g->players[i];
        if (p->gone) continue;
        put_u8(out, &o, p->id);
        put_i16(out, &o, p->x16);
        put_i16(out, &o, p->y16);
        put_u8(out, &o, p->flags);
        put_u8(out, &o, p->hp);
        np++;
    }
    out[np_off] = np;

    put_u8(out, &o, g->nBombs);
    for (int i = 0; i < g->nBombs; i++) {
        const Bomb *b = &g->bombs[i];
        put_i16(out, &o, b->x16);
        put_i16(out, &o, b->y16);
        put_u8(out, &o, b->fuse);
        put_u8(out, &o, b->power);
    }

    put_u8(out, &o, g->nPickups);
    for (int i = 0; i < g->nPickups; i++) {
        const Pickup *pk = &g->pickups[i];
        put_u8(out, &o, pk->tx);
        put_u8(out, &o, pk->ty);
        put_u8(out, &o, pk->kind);
    }

    /* Map dirty block. Keyframe every 30 ticks (1 Hz). */
    uint16_t lo, hi;
    if ((g->tick % 30) == 0) {
        lo = 0;
        hi = MAP_W * MAP_H;
    } else if (g->dirty_lo == g->dirty_hi) {
        lo = 0;
        hi = 0;
    } else {
        lo = g->dirty_lo;
        hi = g->dirty_hi;
    }

    put_u16(out, &o, lo);
    /* Reserve space for u16 length, fill after RLE. */
    size_t len_off = o;
    put_u16(out, &o, 0);
    if (hi > lo) {
        size_t written = rle_encode(g->tiles, lo, (size_t)(hi - lo), out, &o);
        uint8_t b[2] = { (uint8_t)written, (uint8_t)(written >> 8) };
        memcpy(out + len_off, b, 2);
    }

    /* Clear dirty range — the caller has now observed it. */
    g->dirty_lo = g->dirty_hi = 0;
    return o;
}

/* ---- event encoders ------------------------------------------------- */

size_t proto_event_bomb_placed(uint8_t owner, uint8_t tx, uint8_t ty, uint8_t power, uint8_t *out) {
    out[0] = OP_EVENT; out[1] = EVT_BOMB_PLACED;
    out[2] = owner; out[3] = tx; out[4] = ty; out[5] = power;
    return 6;
}
size_t proto_event_explosion(uint8_t tx, uint8_t ty, uint8_t power,
                              uint8_t reach_east, uint8_t reach_west,
                              uint8_t reach_south, uint8_t reach_north,
                              uint8_t *out) {
    out[0] = OP_EVENT; out[1] = EVT_EXPLOSION;
    out[2] = tx; out[3] = ty; out[4] = power;
    out[5] = reach_east; out[6] = reach_west;
    out[7] = reach_south; out[8] = reach_north;
    return 9;
}
size_t proto_event_brick_broken(uint8_t tx, uint8_t ty, uint8_t *out) {
    out[0] = OP_EVENT; out[1] = EVT_BRICK_BROKEN;
    out[2] = tx; out[3] = ty;
    return 4;
}
size_t proto_event_kill(uint8_t by_id, uint8_t victim_id, uint8_t *out) {
    out[0] = OP_EVENT; out[1] = EVT_KILL;
    out[2] = by_id; out[3] = victim_id;
    return 4;
}
size_t proto_event_pickup_taken(uint8_t pid, uint8_t tx, uint8_t ty, uint8_t kind, uint8_t *out) {
    out[0] = OP_EVENT; out[1] = EVT_PICKUP_TAKEN;
    out[2] = pid; out[3] = tx; out[4] = ty; out[5] = kind;
    return 6;
}
size_t proto_event_round_end(uint8_t winner_id, uint8_t *out) {
    out[0] = OP_EVENT; out[1] = EVT_ROUND_END;
    out[2] = winner_id;
    return 3;
}
size_t proto_event_mode_change(uint8_t mode, uint8_t *out) {
    out[0] = OP_EVENT; out[1] = EVT_MODE_CHANGE;
    out[2] = mode;
    return 3;
}
size_t proto_event_phase_change(uint8_t phase, uint8_t countdown_seconds, uint8_t *out) {
    out[0] = OP_EVENT; out[1] = EVT_PHASE_CHANGE;
    out[2] = phase; out[3] = countdown_seconds;
    return 4;
}

size_t proto_event_lobby_roster(const Game *g, uint8_t *out, size_t cap) {
    if (cap < 3) return 0;
    size_t o = 0;
    put_u8(out, &o, OP_EVENT);
    put_u8(out, &o, EVT_LOBBY_ROSTER);
    size_t n_off = o;
    put_u8(out, &o, 0);
    uint8_t n = 0;
    for (int i = 0; i < g->nPlayers; i++) {
        const Player *p = &g->players[i];
        if (p->gone) continue;
        /* size: 1(pid) + 1(nameLen) + nameLen + 1(color) + 1(flags) = 4 + nameLen */
        uint8_t nameLen = 0;
        while (nameLen < 15 && p->name[nameLen]) nameLen++;
        if (o + 4 + nameLen > cap) break;
        put_u8(out, &o, p->id);
        put_u8(out, &o, nameLen);
        memcpy(out + o, p->name, nameLen); o += nameLen;
        put_u8(out, &o, p->color);
        uint8_t flags = 0;
        if (p->ready)  flags |= 0x01;
        if (p->is_bot) flags |= 0x02;
        /* Bits 2..3 carry the bot's difficulty PREFERENCE, not the resolved
         * level — so the lobby UI keeps showing "random" for slots the user
         * picked random for, even after the server has rolled the dice. */
        /* Bits 2..4 carry the bot's difficulty PREFERENCE (0..3 fixed tiers
         * or 4 = random). Two bits weren't enough once Elite landed — bumped
         * to three so the client can read 0..7. Bits 5..7 still free. */
        flags |= (uint8_t)((p->bot_diff_pref & 0x07) << 2);
        put_u8(out, &o, flags);
        n++;
    }
    out[n_off] = n;
    return o;
}

size_t proto_encode_event(const Event *e, uint8_t *out) {
    if (!e) return 0;
    switch (e->kind) {
        case EVT_BOMB_PLACED:
            return proto_event_bomb_placed(e->a, e->b, e->c, e->d, out);
        case EVT_EXPLOSION:
            /* a=tx b=ty c=power d=reach-E e=reach-W f=reach-S g=reach-N */
            return proto_event_explosion(e->a, e->b, e->c,
                                          e->d, e->e, e->f, e->g, out);
        case EVT_BRICK_BROKEN:
            return proto_event_brick_broken(e->a, e->b, out);
        case EVT_KILL:
            return proto_event_kill(e->a, e->b, out);
        case EVT_PICKUP_TAKEN:
            return proto_event_pickup_taken(e->a, e->b, e->c, e->d, out);
        case EVT_ROUND_END:
            return proto_event_round_end(e->a, out);
        case EVT_MODE_CHANGE:
            return proto_event_mode_change(e->a, out);
        case EVT_PHASE_CHANGE:
            return proto_event_phase_change(e->a, e->b, out);
        default:
            return 0;
    }
}

size_t proto_pong(uint8_t nonce, uint8_t *out) {
    out[0] = OP_PONG; out[1] = nonce;
    return 2;
}
size_t proto_chat(uint8_t from_id, uint8_t emote, uint8_t *out) {
    out[0] = OP_CHAT; out[1] = from_id; out[2] = emote;
    return 3;
}

/* ---- parsers -------------------------------------------------------- */

int proto_parse_hello(const uint8_t *in, size_t len,
                      char name_out[16], uint8_t *color_out, uint8_t *mode_out,
                      uint8_t *flags_out) {
    if (len < 4) return -1;
    if (in[0] != OP_HELLO) return -1;
    uint8_t nameLen = in[1];
    if (nameLen > 15) return -1;
    if (len < (size_t)2 + nameLen + 2) return -1;
    memcpy(name_out, in + 2, nameLen);
    name_out[nameLen] = '\0';
    *color_out = in[2 + nameLen];
    *mode_out  = in[2 + nameLen + 1];
    if (*color_out > 7) return -1;
    if (*mode_out  > 3) return -1;
    /* Optional trailing flags byte. Legacy clients (no flags) → 0. */
    *flags_out = (len >= (size_t)2 + nameLen + 3) ? in[2 + nameLen + 2] : 0;
    return 0;
}

int proto_parse_input(const uint8_t *in, size_t len, uint8_t *bits_out) {
    if (len < 2) return -1;
    if (in[0] != OP_INPUT) return -1;
    /* bit 6 = ready (lobby), bit 7 still reserved. */
    if (in[1] & 0x80) return -1;
    *bits_out = in[1];
    return 0;
}

int proto_parse_ping(const uint8_t *in, size_t len, uint8_t *nonce_out) {
    if (len < 2) return -1;
    if (in[0] != OP_PING) return -1;
    *nonce_out = in[1];
    return 0;
}

int proto_parse_chat(const uint8_t *in, size_t len, uint8_t *from_out, uint8_t *emote_out) {
    if (len < 3) return -1;
    if (in[0] != OP_CHAT) return -1;
    *from_out  = in[1];
    *emote_out = in[2];
    return 0;
}

int proto_parse_lobby_cmd(const uint8_t *in, size_t len, uint8_t *cmd_out, uint8_t *arg_out) {
    if (len < 2) return -1;
    if (in[0] != OP_LOBBY_CMD) return -1;
    *cmd_out = in[1];
    *arg_out = (len >= 3) ? in[2] : 0;
    return 0;
}
