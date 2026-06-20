/*
 * Standalone smoke test for the bot AI.
 *
 * Boots a Game with four bots seeded in the four canonical corners, then
 * runs 600 ticks (20 s @ 30 Hz). Asserts that at least one bomb was
 * placed and at least one brick was destroyed, then dumps the win
 * tally. Compile via `make tests`.
 */
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bot.h"
#include "game.h"

int main(void) {
    Game g;
    game_init(&g, MODE_CLASSIC, 0xC0FFEEu);

    /* Four bots: two easy, two hard. */
    const uint8_t diffs[4] = { 0, 2, 1, 2 };
    for (int i = 0; i < 4; i++) {
        int pid = game_join(&g, "BOT", (uint8_t)i);
        assert(pid == i);
        bot_init(&g, (uint8_t)pid, diffs[i]);
    }

    /* Count the bricks before so we can verify destruction occurred. */
    int bricks_before = 0;
    for (int i = 0; i < MAP_W * MAP_H; i++) {
        if (g.tiles[i] == TK_BRICK) bricks_before++;
    }

    int bombs_seen = 0;
    int kills_seen = 0;
    int explosions_seen = 0;
    for (int t = 0; t < 600; t++) {
        for (uint8_t pid = 0; pid < g.nPlayers; pid++) {
            if (bot_is_bot(&g, pid)) bot_tick(&g, pid);
        }
        game_tick(&g);
        for (int i = 0; i < g.nEvents; i++) {
            switch (g.events[i].kind) {
                case EVT_BOMB_PLACED: bombs_seen++;     break;
                case EVT_EXPLOSION:   explosions_seen++; break;
                case EVT_KILL:        kills_seen++;     break;
                default: break;
            }
        }
    }

    int bricks_after = 0;
    for (int i = 0; i < MAP_W * MAP_H; i++) {
        if (g.tiles[i] == TK_BRICK) bricks_after++;
    }

    int bricks_destroyed = bricks_before - bricks_after;
    printf("ticks=600 bombs_placed=%d explosions=%d kills=%d "
           "bricks_before=%d bricks_after=%d destroyed=%d\n",
           bombs_seen, explosions_seen, kills_seen,
           bricks_before, bricks_after, bricks_destroyed);

    printf("wins[]:");
    for (int i = 0; i < g.nPlayers; i++) {
        printf(" %s=%u", g.players[i].name, g.wins[i]);
    }
    printf("\n");

    assert(bombs_seen >= 1 && "expected at least one bomb placement");
    assert(bricks_destroyed >= 1 && "expected at least one brick destroyed");

    printf("OK\n");
    return 0;
}
