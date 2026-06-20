/*
 * Per-mode configuration table + tick-time overlays (shrinking battle-royale
 * ring, legacy sudden-death wall drop, pickup-pool filter). The numeric mode
 * IDs match src/shared/modes.js — keep them aligned with HELLO's `mode` byte.
 */
#ifndef BOMBMAN_MODES_H
#define BOMBMAN_MODES_H

#include <stdbool.h>
#include <stdint.h>

#include "game.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Pickup-pool bitmask. Bit positions match the PK_* numeric ids so that
 * (mask & (1u << PK_FIRE)) means "FIRE is enabled". PK_NONE is implicit. */
#define PM_FIRE       (1u << PK_FIRE)
#define PM_BOMB       (1u << PK_BOMB)
#define PM_SPEED      (1u << PK_SPEED)
#define PM_KICK       (1u << PK_KICK)
#define PM_PUNCH      (1u << PK_PUNCH)
#define PM_GHOST      (1u << PK_GHOST)
#define PM_SHIELD     (1u << PK_SHIELD)
#define PM_LINE_BOMB  (1u << PK_LINE_BOMB)
#define PM_DASH       (1u << PK_DASH)

#define PM_CLASSIC (PM_FIRE | PM_BOMB | PM_SPEED | PM_KICK)
#define PM_LEGACY  (PM_FIRE | PM_BOMB)  /* 1985 ruleset: no speed, no kick */
#define PM_ALL     (PM_FIRE | PM_BOMB | PM_SPEED | PM_KICK | PM_PUNCH | \
                    PM_GHOST | PM_SHIELD | PM_LINE_BOMB | PM_DASH)

typedef struct {
    uint8_t  target_wins;        /* 3 or 5 */
    bool     shrink;             /* battle royale arena shrink */
    uint16_t shrink_start_tick;  /* tick at which the lava ring begins */
    uint16_t shrink_step_ticks;  /* one ring of lava per N ticks */
    uint16_t pickup_mask;        /* bitmask of allowed PICKUP kinds */
    bool     friendly_fire;
    bool     sudden_death;       /* legacy: drop walls inward from edges */
    bool     wild_pickups;       /* fun: also enable LINE_BOMB/DASH/GHOST */
} ModeCfg;

extern const ModeCfg MODE_CFG[4];

/* Drives shrink + sudden-death overlays. Called from the main game tick. */
void    modes_tick_overlay(Game *g);

/* Pickup-drop kind picker. `rng` is the same xorshift32 state used elsewhere
 * so drops stay deterministic. Returns PK_NONE if the mask is empty. */
uint8_t modes_pick_kind(uint8_t mode, uint32_t *rng);

#ifdef __cplusplus
} /* extern "C" */
#endif

#endif
