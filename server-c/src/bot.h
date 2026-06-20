#ifndef BOMBMAN_BOT_H
#define BOMBMAN_BOT_H

#include <stdbool.h>
#include <stdint.h>

#include "game.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Mark player `pid` as a bot with the given difficulty preference
 * (0=stupid, 1=avg, 2=expert, 3=random — resolved per round) and assign a
 * themed display name. The game engine itself stays oblivious — bots and
 * humans share the same Player slot, the only difference is that bot_tick()
 * drives input_bits instead of a network INPUT frame. */
void bot_init(Game *g, uint8_t pid, uint8_t difficulty_pref);

/* Resolve a preference (0..2 or 3=random) into an effective 0..2 difficulty.
 * Used by start_new_round to re-roll the random preference each round. */
uint8_t bot_resolve_diff(uint8_t pref);

/* Compute one tick of decisions for bot `pid` and call game_set_input().
 * Must be invoked once per tick BEFORE game_tick() so the new input lands
 * the same frame. No-op for non-bot or dead players. */
void bot_tick(Game *g, uint8_t pid);

/* True iff slot `pid` is a bot. */
bool bot_is_bot(const Game *g, uint8_t pid);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif
