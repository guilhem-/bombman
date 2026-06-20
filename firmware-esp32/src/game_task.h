// Bombman C3 — engine tick task.
//
// A dedicated FreeRTOS task ticks the pure-C engine at 30 Hz (Config::TICK_MS),
// drives every bot via bot_tick(), encodes the STATE snapshot via proto_state(),
// and fans it out through WsHub::broadcastBinary(). Running on its own task
// lets the WiFi/HTTP/AsyncTCP threads keep up without the engine starving when
// the loop() is busy with the captive DNS responder.

#pragma once

#include <stdint.h>

extern "C" {
#include "game.h"
}

namespace GameTask {

// Spawn the tick task. Idempotent — calling twice is a no-op.
// Stack 8 KB, priority 2 (above idle, below WiFi).
void start(Game* game);

} // namespace GameTask
