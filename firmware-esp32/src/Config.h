// Bombman C3 — global tunable constants.
// Header-only: include where needed; no .cpp.

#pragma once

#include <Arduino.h>

namespace Config {

// WiFi soft-AP — open network so phones can join with a single tap.
constexpr const char* AP_SSID = "Bombman";
constexpr const char* AP_PSK  = "";              // empty = open network
constexpr uint8_t     AP_CHANNEL = 1;
// Soft-AP simultaneous client cap. ESP-IDF caps max_connection at ~10; the
// game itself caps players at MAX_PLAYERS (8). Match here so the radio never
// admits more sockets than the engine has player slots.
constexpr uint8_t     MAX_CLIENTS = 8;

// Captive portal / mDNS — http://bombman.local resolves on the AP subnet.
constexpr const char* MDNS_HOST = "bombman";

// Wildcard DNS so every probe domain resolves to us, popping the OS captive
// sheet automatically and dropping players straight into the game.
constexpr bool CAPTIVE_DNS_ENABLED = true;

// Game loop cadence — must match TICK_HZ in ../server-c/src/game.h (30 Hz).
// 33 ms ≈ 30.30 Hz; vTaskDelayUntil compensates for jitter so we land on the
// engine's tick budget regardless of WiFi stack hiccups.
constexpr uint32_t TICK_MS = 33;

// WebSocket housekeeping cadence.
constexpr uint32_t WS_CLEANUP_INTERVAL_MS = 1000;   // ws.cleanupClients()
constexpr uint32_t WS_PING_INTERVAL_MS    = 15000;  // keep NATs warm

// WebSocket endpoint path. Frozen — the client wires this in shared/net.js.
constexpr const char* WS_PATH = "/ws";

} // namespace Config
