#ifndef BOMBMAN_PROTO_H
#define BOMBMAN_PROTO_H

#include <stddef.h>
#include <stdint.h>

#include "game.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Opcodes — mirror src/shared/opcodes.js. */
#define OP_HELLO   0x01
#define OP_WELCOME 0x02
#define OP_INPUT   0x03
#define OP_STATE   0x04
#define OP_EVENT   0x05
#define OP_CHAT    0x06
#define OP_PING    0x07
#define OP_PONG    0x08
#define OP_LOBBY_CMD 0x09

/* LOBBY_CMD sub-commands (payload after [op][cmd]). */
#define LOBBY_CMD_ADD_BOT          0x01
#define LOBBY_CMD_REMOVE_ALL_BOTS  0x02
#define LOBBY_CMD_REMOVE_BOT       0x03
#define LOBBY_CMD_SET_WINS_TARGET  0x04

/* Max encoded STATE size: header + 8 players * 7B + 32 bombs * 6B + 64
 * pickups * 3B + 4B dirty hdr + worst-case RLE (2 * MAP_W*MAP_H). */
#define PROTO_STATE_MAX  768

size_t proto_welcome(uint8_t pid, uint8_t tick_hz, uint8_t map_w, uint8_t map_h,
                     uint16_t seed, uint8_t *out);

/* Encode STATE. After this returns, the game's dirty range is reset. */
size_t proto_state(Game *g, uint8_t *out);

/* Event encoders — sized for the worst payload. Returns bytes written. */
size_t proto_event_bomb_placed(uint8_t owner, uint8_t tx, uint8_t ty, uint8_t power, uint8_t *out);
/* EXPLOSION carries the centre + per-arm reach (tiles past centre where flame
 * is placed, 0 = no flame in that direction). Client paints exactly these
 * tiles instead of re-deriving from its own tile view. */
size_t proto_event_explosion(uint8_t tx, uint8_t ty, uint8_t power,
                              uint8_t reach_east, uint8_t reach_west,
                              uint8_t reach_south, uint8_t reach_north,
                              uint8_t *out);
size_t proto_event_brick_broken(uint8_t tx, uint8_t ty, uint8_t *out);
size_t proto_event_kill(uint8_t by_id, uint8_t victim_id, uint8_t *out);
size_t proto_event_pickup_taken(uint8_t pid, uint8_t tx, uint8_t ty, uint8_t kind, uint8_t *out);
size_t proto_event_round_end(uint8_t winner_id, uint8_t *out);
size_t proto_event_mode_change(uint8_t mode, uint8_t *out);
size_t proto_event_phase_change(uint8_t phase, uint8_t countdown_seconds, uint8_t *out);
/* LOBBY_ROSTER (EVENT kind 8): encodes every non-gone player slot as
 * [pid][nameLen][name bytes][color][flags] where flags bit 0 = ready and
 * bit 1 = is_bot. The bot's bot_diff_pref is packed into bits 2..4 (0..7;
 * values 0..3 are the fixed tiers stupid/avg/expert/elite, 4 = random). */
size_t proto_event_lobby_roster(const Game *g, uint8_t *out, size_t cap);

/* Generic encoder dispatched by Event.kind — Linux server main.c AND the
 * ESP32 game_task.cpp both call this, so any new EVT_* kind only needs one
 * case here to be visible to both platforms. `out` must be >= 8 bytes. */
size_t proto_encode_event(const Event *e, uint8_t *out);

size_t proto_pong(uint8_t nonce, uint8_t *out);
size_t proto_chat(uint8_t from_id, uint8_t emote, uint8_t *out);

/* Parsers — return 0 ok / -1 malformed. Output args must all be present. */
int proto_parse_hello(const uint8_t *in, size_t len,
                      char name_out[16], uint8_t *color_out, uint8_t *mode_out,
                      uint8_t *flags_out);
/* HELLO flag bits — see src/client/ui/lobby.js HELLO_FLAG. */
#define HELLO_FLAG_PRACTICE_VS_AI  0x01
int proto_parse_input(const uint8_t *in, size_t len, uint8_t *bits_out);
int proto_parse_ping(const uint8_t *in, size_t len, uint8_t *nonce_out);
int proto_parse_chat(const uint8_t *in, size_t len, uint8_t *from_out, uint8_t *emote_out);
/* Parse [op=0x09][cmd][arg?] — arg defaults to 0 if not present. */
int proto_parse_lobby_cmd(const uint8_t *in, size_t len, uint8_t *cmd_out, uint8_t *arg_out);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif
