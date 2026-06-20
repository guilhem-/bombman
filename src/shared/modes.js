// Game-mode catalogue. The numeric mode id is what travels on the wire
// in HELLO (0x01) and EVENT MODE_CHANGE. Keep these values stable —
// the C server, the ESP32 firmware, and the JS client all key off them.

import { PICKUP } from './state.js';

export const MODE = Object.freeze({
  CLASSIC: 0,
  BATTLE_ROYALE: 1,
  LEGACY: 2,
  FUN: 3,
});

// All pickups available in modern modes.
const ALL_PICKUPS = Object.freeze([
  PICKUP.FIRE,
  PICKUP.BOMB,
  PICKUP.SPEED,
  PICKUP.KICK,
  PICKUP.PUNCH,
  PICKUP.GHOST,
  PICKUP.SHIELD,
  PICKUP.LINE_BOMB,
  PICKUP.DASH,
]);

// The original-Bomberman subset for LEGACY.
const LEGACY_PICKUPS = Object.freeze([
  PICKUP.FIRE,
  PICKUP.BOMB,
  PICKUP.SPEED,
]);

// Per-mode configuration. lavaRingStartTick === -1 means "never".
export const MODE_CONFIG = Object.freeze({
  [MODE.CLASSIC]: Object.freeze({
    name: 'classic',
    wins: 3,
    shrink: false,
    allowedPickups: ALL_PICKUPS,
    lavaRingStartTick: -1,
    friendlyFire: true,
  }),
  [MODE.BATTLE_ROYALE]: Object.freeze({
    name: 'battle_royale',
    wins: 1,
    shrink: true,
    allowedPickups: ALL_PICKUPS,
    lavaRingStartTick: 30 * 45, // 45 s of grace then the ring closes
    friendlyFire: true,
  }),
  [MODE.LEGACY]: Object.freeze({
    name: 'legacy',
    wins: 3,
    shrink: false,
    allowedPickups: LEGACY_PICKUPS,
    lavaRingStartTick: -1,
    friendlyFire: true,
  }),
  [MODE.FUN]: Object.freeze({
    name: 'fun',
    wins: 5,
    shrink: false,
    allowedPickups: ALL_PICKUPS,
    lavaRingStartTick: -1,
    friendlyFire: false,
  }),
});
