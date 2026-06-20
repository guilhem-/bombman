// Bombman C3 — NVS-backed persistence.
//
// Two values survive across reboots:
//   * lastMode  — the mode byte the host last chose (0..3 = CLASSIC, BR,
//                 LEGACY, FUN). Resumes the same play style after a brownout.
//   * highScore — best-ever wins-in-a-match number, shown on the lobby
//                 scoreboard. Tiny — fits in a uint16_t.
//
// Header-only API; the implementation uses Preferences (the IDF wrapper).

#pragma once

#include <Arduino.h>

namespace Persistence {

// One-time begin (called from setup() before any get/save). Safe to call again.
void begin();

// Last-used mode (0..3). Returns the supplied default if unset.
uint8_t loadLastMode(uint8_t fallback = 0);
bool    saveLastMode(uint8_t mode);

// High score (max wins across all stored matches).
uint16_t loadHighScore();
bool     saveHighScore(uint16_t wins);

// Wipe everything (factory reset).
bool clearAll();

} // namespace Persistence
