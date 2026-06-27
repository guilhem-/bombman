// =============================================================================
// Bombman C3 — WebSocket Hub
// =============================================================================
//
// Wire format is the BINARY protocol defined in ../server-c/src/proto.h. The
// hub is a thin shim:
//   * inbound  — dispatch by opcode (HELLO, INPUT, PING, CHAT) → call into the
//                C engine (game_join / game_set_input / ...).
//   * outbound — broadcastBinary() and sendBinaryTo() copy the buffer into an
//                AsyncWebSocketMessageBuffer with WS binary opcode.
//
// One AsyncWebSocketClient::id() ↔ one engine player id (pid). The mapping is
// kept here so the engine never sees the AsyncWebSocket type.
//
// =============================================================================

#pragma once

#include <ESPAsyncWebServer.h>
#include <stdint.h>
#include <stddef.h>

extern "C" {
#include "game.h"
}

namespace WsHub {

// Wire up `/ws` on `server` and attach `ws.onEvent(...)`. `ws` MUST outlive
// the server (typically a file-scope global). `game` is the authoritative
// engine state that inbound frames mutate.
void install(AsyncWebServer& server, AsyncWebSocket& ws, Game* game);

// Periodic housekeeping (cleanupClients, keep-alive ping). Call from loop().
void tick();

// Broadcast a raw binary frame to every connected client. The buffer is
// copied — caller may reuse it immediately.
void broadcastBinary(const uint8_t* buf, size_t len);

// Encode + broadcast the current lobby roster (EVENT kind LOBBY_ROSTER).
// No-op outside PHASE_LOBBY. Called by the tick task on transitions into
// LOBBY so re-mounted ready overlays see fresh ready flags rather than a
// stale cached snapshot from before the last match.
void broadcastLobbyRoster();

// Unicast a raw binary frame to one client (by AsyncWebSocketClient::id()).
// No-op if the client has gone away.
void sendBinaryTo(uint32_t wsClientId, const uint8_t* buf, size_t len);

// Look up the engine pid for an AsyncWebSocket client id (or -1 if no slot).
int  pidForWsClient(uint32_t wsClientId);

} // namespace WsHub
