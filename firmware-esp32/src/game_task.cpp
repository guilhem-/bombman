// Bombman C3 — engine tick task implementation.
//
// One iteration:
//   1. For every player slot flagged is_bot, call bot_tick() so it can update
//      its cached input_bits BEFORE game_tick() consumes them.
//   2. game_tick() — advances physics, fuses, explosions, pickups, ring shrink.
//   3. proto_state() — emits the dirty-range STATE frame (≤ PROTO_STATE_MAX
//      bytes). Resets the engine's dirty range so subsequent ticks are deltas.
//   4. broadcastBinary() — fan-out to every WS client.
// Then drain the per-tick event queue and emit one EVENT frame per entry.
//
// Timing: vTaskDelayUntil(&tWake, TICK_MS) locks the cadence so the engine
// runs on a steady wall-clock rhythm regardless of how long the WiFi stack
// took. If a tick overruns we don't compensate (we'd rather skip than batch).

#include "game_task.h"

#include "Config.h"
#include "WsHub.h"

#include <Arduino.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

extern "C" {
#include "bot.h"
#include "modes.h"
#include "proto.h"
}

namespace GameTask {

namespace {

TaskHandle_t s_taskHandle = nullptr;
Game*        s_game       = nullptr;

void encodeAndBroadcastEvent(const Event* e) {
    /* EXPLOSION grew to 9 B (centre + 4 arm reaches). LOBBY_ROSTER is bigger
     * still but it doesn't pass through this path. 16 B fits any per-tick
     * event the engine emits today with headroom. */
    uint8_t buf[16];
    const size_t n = proto_encode_event(e, buf);
    if (n > 0) WsHub::broadcastBinary(buf, n);
}

void tickOnce(uint8_t* stateBuf) {
    Game* g = s_game;
    if (!g) return;

    // 1. Drive bots first so their input is fresh for this tick.
    for (uint8_t pid = 0; pid < g->nPlayers; ++pid) {
        if (bot_is_bot(g, pid)) bot_tick(g, pid);
    }

    // 2. Advance the world.
    const uint8_t prevPhase = g->phase;
    game_tick(g);

    // 3. STATE delta to all clients.
    const size_t n = proto_state(g, stateBuf);
    if (n > 0) WsHub::broadcastBinary(stateBuf, n);

    // 4. Drain the per-tick event queue. game_tick() leaves them in g->events;
    //    we encode one frame each and clear the count so the next tick starts
    //    with an empty queue.
    for (uint8_t i = 0; i < g->nEvents; ++i) encodeAndBroadcastEvent(&g->events[i]);
    g->nEvents = 0;

    // 5. Fan out a fresh LOBBY_ROSTER on every transition INTO lobby (e.g.
    //    MATCH_END → LOBBY). game_tick clears human ready flags on that edge
    //    but the event queue only carries PHASE_CHANGE; without the roster,
    //    re-mounted ready overlays show stale "everyone ready" state from
    //    before the last match.
    if (prevPhase != PHASE_LOBBY && g->phase == PHASE_LOBBY) {
        WsHub::broadcastLobbyRoster();
    }
}

void taskMain(void* /*arg*/) {
    // STATE buffer reused every tick — 768 bytes on the task stack is fine.
    uint8_t stateBuf[PROTO_STATE_MAX];

    TickType_t tWake = xTaskGetTickCount();
    const TickType_t kPeriod = pdMS_TO_TICKS(Config::TICK_MS);
    for (;;) {
        tickOnce(stateBuf);
        vTaskDelayUntil(&tWake, kPeriod);
    }
}

} // anonymous namespace

void start(Game* game) {
    if (s_taskHandle) return;
    s_game = game;
    // 8 KB stack: BFS arrays in bot.c are ~MAP_W*MAP_H bytes each (≈ 200 B)
    // and proto_state's local RLE buffer is small; this leaves comfortable
    // headroom for AsyncTCP callbacks invoked from within binaryAll().
    xTaskCreatePinnedToCore(
        taskMain, "gameTick",
        /*stack=*/8192, nullptr,
        /*prio=*/2, &s_taskHandle,
        /*core=*/0);   // C3 is single-core; pin explicitly anyway.
    Serial.println("[game] tick task started @ 30 Hz");
}

} // namespace GameTask
