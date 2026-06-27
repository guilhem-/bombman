// Bombman C3 — WebSocket protocol bridge.
//
// Inbound binary frames are routed by opcode to the pure-C protocol parsers
// (proto_parse_hello / proto_parse_input / proto_parse_ping / proto_parse_chat)
// which then mutate the engine via game_join / game_set_input. Outbound STATE
// snapshots and EVENT frames are produced by game_task.cpp and pushed through
// broadcastBinary() here.
//
// Slot reservation: WS_EVT_CONNECT records a free row in s_slots and replies
// to the client's HELLO with a WELCOME carrying the assigned pid. Disconnect
// frees the row (and the engine slot via game_set_input + flagging as
// offline — the engine itself has no `leave` call yet; setting input to 0
// and clearing flags is enough for the human-vs-bot logic to ignore them).

#include "WsHub.h"

#include "Config.h"

#include <Arduino.h>
#include <string.h>

extern "C" {
#include "proto.h"
#include "bot.h"
#include "game.h"
}

namespace WsHub {

namespace {

AsyncWebSocket* s_ws   = nullptr;
Game*           s_game = nullptr;

uint32_t s_lastCleanupMs = 0;
uint32_t s_lastPingMs    = 0;

// wsClientId → pid map. MAX_CLIENTS rows; -1 == free. We don't use a hashmap
// because the table is tiny and lookups are O(8).
struct Slot {
    uint32_t wsId;     // AsyncWebSocketClient::id(); 0 == free
    int      pid;      // engine player id (0..MAX_PLAYERS-1); -1 == none
};
Slot s_slots[Config::MAX_CLIENTS] = {};

Slot* slotByWsId(uint32_t wsId) {
    for (auto& s : s_slots) if (s.wsId == wsId) return &s;
    return nullptr;
}

Slot* slotAllocate(uint32_t wsId) {
    for (auto& s : s_slots) {
        if (s.wsId == 0) {
            s.wsId = wsId;
            s.pid  = -1;
            return &s;
        }
    }
    return nullptr;
}

void slotFree(uint32_t wsId) {
    for (auto& s : s_slots) {
        if (s.wsId == wsId) {
            s.wsId = 0;
            s.pid  = -1;
            return;
        }
    }
}

// --- send helpers ----------------------------------------------------------
void sendBinaryRaw(AsyncWebSocketClient* client, const uint8_t* buf, size_t len) {
    if (!client || !buf || len == 0) return;
    // AsyncWebSocket copies into its own buffer via makeBuffer(); we don't
    // need to keep `buf` alive after this call returns.
    client->binary(const_cast<uint8_t*>(buf), len);
}

// Broadcast the lobby roster (EVENT kind 8). No-op outside PHASE_LOBBY.
// Renamed to avoid shadowing the public WsHub::broadcastLobbyRoster forwarder
// added so the tick task can call this from outside the anonymous namespace.
void bcastLobbyRoster() {
    if (!s_ws || !s_game) return;
    if (s_game->phase != PHASE_LOBBY) return;
    uint8_t buf[256];
    size_t n = proto_event_lobby_roster(s_game, buf, sizeof(buf));
    if (n) s_ws->binaryAll(buf, n);
}

// Append one bot at the next free pid. Returns the new pid or -1.
int addOneBot(uint8_t diff) {
    if (diff > 4) diff = 2;   /* 0..3 fixed tiers (stupid/avg/expert/elite), 4 = random */
    for (int i = 0; i < s_game->nPlayers; i++) {
        if (s_game->players[i].gone) {
            Player* p = &s_game->players[i];
            uint8_t color = p->color;
            uint8_t id = p->id;
            memset(p, 0, sizeof(*p));
            p->id = id;
            p->color = color;
            p->flags = PF_ALIVE;
            p->hp = 1;
            p->bombs_max = 1;
            p->power = 2;
            p->speed = 2;
            strncpy(p->name, "BOT", sizeof(p->name) - 1);
            bot_init(s_game, (uint8_t)i, diff);
            p->ready = 1;
            return i;
        }
    }
    if (s_game->nPlayers >= MAX_PLAYERS) return -1;
    char nm[8] = "BOT";
    int pid = game_join(s_game, nm, (uint8_t)s_game->nPlayers);
    if (pid < 0) return -1;
    bot_init(s_game, (uint8_t)pid, diff);
    s_game->players[pid].ready = 1;
    return pid;
}

// --- inbound dispatch ------------------------------------------------------
void handleHello(AsyncWebSocketClient* client, const uint8_t* data, size_t len) {
    char    name[16] = {0};
    uint8_t color = 0, mode = 0, flags = 0;
    if (proto_parse_hello(data, len, name, &color, &mode, &flags) != 0) {
        Serial.printf("[ws] ws#%u bad HELLO\n", (unsigned)client->id());
        return;
    }

    Slot* slot = slotByWsId(client->id());
    if (!slot) slot = slotAllocate(client->id());
    if (!slot) {
        Serial.printf("[ws] ws#%u no free slot\n", (unsigned)client->id());
        client->close(1013, "full");
        return;
    }

    if (slot->pid < 0) {
        const int pid = game_join(s_game, name, color);
        if (pid < 0) {
            Serial.printf("[ws] ws#%u engine join failed\n", (unsigned)client->id());
            client->close(1013, "full");
            slotFree(client->id());
            return;
        }
        slot->pid = pid;
    }

    Serial.printf("[ws] ws#%u HELLO name=%.15s color=%u mode=%u flags=0x%02x -> pid=%d\n",
                  (unsigned)client->id(), name, color, mode, flags, slot->pid);

    uint8_t out[16];
    const size_t n = proto_welcome((uint8_t)slot->pid, TICK_HZ, MAP_W, MAP_H,
                                   (uint16_t)s_game->seed, out);
    sendBinaryRaw(client, out, n);

    // Practice-vs-AI: top up to 4 with bots and pre-mark them ready so the
    // lobby gate clears on the lone human's READY toggle.
    if (flags & HELLO_FLAG_PRACTICE_VS_AI) {
        const int target = 4;
        while (s_game->nPlayers < target && s_game->nPlayers < MAX_PLAYERS) {
            char nm[8] = "BOT";
            int bid = game_join(s_game, nm, (uint8_t)s_game->nPlayers);
            if (bid < 0) break;
            bot_init(s_game, (uint8_t)bid, /*difficulty=*/1);
            s_game->players[bid].ready = 1;
        }
    }
    bcastLobbyRoster();
}

void handleInput(AsyncWebSocketClient* client, const uint8_t* data, size_t len) {
    Slot* slot = slotByWsId(client->id());
    if (!slot || slot->pid < 0) return;
    uint8_t bits = 0;
    if (proto_parse_input(data, len, &bits) != 0) return;
    uint8_t was_ready = s_game->players[slot->pid].ready;
    game_set_input(s_game, (uint8_t)slot->pid, bits);
    if (s_game->phase == PHASE_LOBBY
        && was_ready != s_game->players[slot->pid].ready) {
        bcastLobbyRoster();
    }
}

void handleLobbyCmd(AsyncWebSocketClient* /*client*/, const uint8_t* data, size_t len) {
    uint8_t cmd = 0, arg = 0;
    if (proto_parse_lobby_cmd(data, len, &cmd, &arg) != 0) return;
    if (s_game->phase != PHASE_LOBBY) return;
    int changed = 0;
    switch (cmd) {
        case LOBBY_CMD_ADD_BOT:
            if (addOneBot(arg) >= 0) changed = 1;
            break;
        case LOBBY_CMD_REMOVE_ALL_BOTS:
            for (int i = 0; i < s_game->nPlayers; i++) {
                if (!s_game->players[i].gone && s_game->players[i].is_bot) {
                    game_remove_slot(s_game, (uint8_t)i);
                    changed = 1;
                }
            }
            break;
        case LOBBY_CMD_REMOVE_BOT:
            if (arg < s_game->nPlayers && !s_game->players[arg].gone
                && s_game->players[arg].is_bot) {
                game_remove_slot(s_game, arg);
                changed = 1;
            }
            break;
        case LOBBY_CMD_SET_WINS_TARGET:
            if (arg < 1) arg = 1;
            if (arg > 9) arg = 9;
            if (s_game->wins_target_override != arg) {
                s_game->wins_target_override = arg;
                changed = 1;
            }
            break;
        default: break;
    }
    if (changed) bcastLobbyRoster();
}

void handlePing(AsyncWebSocketClient* client, const uint8_t* data, size_t len) {
    uint8_t nonce = 0;
    if (proto_parse_ping(data, len, &nonce) != 0) return;
    uint8_t out[4];
    const size_t n = proto_pong(nonce, out);
    sendBinaryRaw(client, out, n);
}

void handleChat(AsyncWebSocketClient* client, const uint8_t* data, size_t len) {
    Slot* slot = slotByWsId(client->id());
    if (!slot || slot->pid < 0) return;
    uint8_t from = 0, emote = 0;
    if (proto_parse_chat(data, len, &from, &emote) != 0) return;
    // Re-stamp the from-id with the authoritative pid so a rogue client can't
    // spoof another player's chat.
    uint8_t out[8];
    const size_t n = proto_chat((uint8_t)slot->pid, emote, out);
    if (s_ws) s_ws->binaryAll(const_cast<uint8_t*>(out), n);
}

// --- WS event router -------------------------------------------------------
void onWsEvent(AsyncWebSocket*       /*server*/,
               AsyncWebSocketClient* client,
               AwsEventType          type,
               void*                 arg,
               uint8_t*              data,
               size_t                len) {
    switch (type) {
        case WS_EVT_CONNECT:
            Serial.printf("[ws] client #%u connected from %s\n",
                          client->id(), client->remoteIP().toString().c_str());
            // Reserve a row but defer engine join until HELLO so we know the
            // client's chosen name/color.
            if (!slotAllocate(client->id())) {
                Serial.printf("[ws] ws#%u no free slot at connect\n",
                              (unsigned)client->id());
                client->close(1013, "full");
            }
            break;

        case WS_EVT_DISCONNECT: {
            Serial.printf("[ws] client #%u disconnected\n", client->id());
            Slot* slot = slotByWsId(client->id());
            bool wasLobby = (s_game && s_game->phase == PHASE_LOBBY);
            if (slot && slot->pid >= 0 && s_game) {
                // Drop the player's input so any pending move stops.
                game_set_input(s_game, (uint8_t)slot->pid, 0);
                // In LOBBY, evict the slot so the roster + ready-gate update.
                if (wasLobby
                    && !s_game->players[slot->pid].is_bot
                    && !s_game->players[slot->pid].gone) {
                    game_remove_slot(s_game, (uint8_t)slot->pid);
                    slotFree(client->id());
                    bcastLobbyRoster();
                    break;
                }
            }
            slotFree(client->id());
            // If we just lost the last human in a running match, terminate
            // it: reset the engine to LOBBY so the next human gets a fresh
            // room (otherwise bots play each other indefinitely).
            if (!wasLobby && s_game) {
                int humans = 0;
                for (auto& sl : s_slots) {
                    if (sl.wsId == 0 || sl.pid < 0) continue;
                    const Player& p = s_game->players[sl.pid];
                    if (!p.gone && !p.is_bot) { humans++; break; }
                }
                if (humans == 0) {
                    uint32_t new_seed = s_game->seed ^ ((uint32_t)s_game->tick + 0x9e3779b9u);
                    if (new_seed == 0) new_seed = 1;
                    uint8_t mode = s_game->mode;
                    game_init(s_game, mode, new_seed);
                    uint8_t buf[8];
                    size_t n = proto_event_phase_change(PHASE_LOBBY, 0, buf);
                    if (n) broadcastBinary(buf, n);
                    Serial.println("[match] no humans left — terminated, reset to LOBBY");
                }
            }
            break;
        }

        case WS_EVT_DATA: {
            AwsFrameInfo* info = static_cast<AwsFrameInfo*>(arg);
            if (!(info && info->final && info->index == 0 &&
                  info->len == len && info->opcode == WS_BINARY)) {
                Serial.printf("[ws] ws#%u dropped non-binary/fragmented frame "
                              "(opcode=%u final=%u idx=%u len=%u)\n",
                              (unsigned)client->id(),
                              info ? (unsigned)info->opcode : 0u,
                              info ? (unsigned)info->final  : 0u,
                              info ? (unsigned)info->index  : 0u,
                              (unsigned)len);
                break;
            }
            if (len < 1) break;
            const uint8_t op = data[0];
            switch (op) {
                case OP_HELLO: handleHello(client, data, len); break;
                case OP_INPUT: handleInput(client, data, len); break;
                case OP_PING:  handlePing (client, data, len); break;
                case OP_CHAT:  handleChat (client, data, len); break;
                case OP_LOBBY_CMD: handleLobbyCmd(client, data, len); break;
                default:
                    Serial.printf("[ws] ws#%u unknown opcode 0x%02x\n",
                                  (unsigned)client->id(), op);
                    break;
            }
            break;
        }

        case WS_EVT_PONG:
        case WS_EVT_ERROR:
        default:
            break;
    }
}

} // anonymous namespace

// =============================================================================
// Public API
// =============================================================================
void install(AsyncWebServer& server, AsyncWebSocket& ws, Game* game) {
    s_ws   = &ws;
    s_game = game;
    for (auto& s : s_slots) { s.wsId = 0; s.pid = -1; }
    ws.onEvent(onWsEvent);
    server.addHandler(&ws);
    Serial.printf("[ws] %s endpoint installed\n", Config::WS_PATH);
}

void tick() {
    if (!s_ws) return;
    const uint32_t now = millis();
    if (now - s_lastCleanupMs >= Config::WS_CLEANUP_INTERVAL_MS) {
        s_lastCleanupMs = now;
        s_ws->cleanupClients();
    }
    if (now - s_lastPingMs >= Config::WS_PING_INTERVAL_MS) {
        s_lastPingMs = now;
        s_ws->pingAll();
    }
}

void broadcastBinary(const uint8_t* buf, size_t len) {
    if (!s_ws || !buf || len == 0) return;
    s_ws->binaryAll(const_cast<uint8_t*>(buf), len);
}

void sendBinaryTo(uint32_t wsClientId, const uint8_t* buf, size_t len) {
    if (!s_ws || !buf || len == 0) return;
    AsyncWebSocketClient* c = s_ws->client(wsClientId);
    sendBinaryRaw(c, buf, len);
}

int pidForWsClient(uint32_t wsClientId) {
    Slot* s = slotByWsId(wsClientId);
    return s ? s->pid : -1;
}

void broadcastLobbyRoster() {
    // Forwards to the anonymous-namespace helper used internally on HELLO /
    // INPUT / LOBBY_CMD edges. Exposed so the tick task can call it on every
    // transition into LOBBY (MATCH_END → LOBBY clears ready flags server-side
    // but only pushes a PHASE_CHANGE; without a fresh roster the client's
    // re-mounted ready overlay reads its stale cached snapshot).
    bcastLobbyRoster();
}

} // namespace WsHub
