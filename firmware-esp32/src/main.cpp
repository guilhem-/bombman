// Bombman C3 — entry point. See README.md for the product pitch.
//
// Bring-up sequence:
//   1. Mount LittleFS (format on first failure).
//   2. Bring up WiFi soft-AP "Bombman" on 192.168.4.1 (open, 8 max clients).
//   3. Run a wildcard DNS responder on UDP/53 for captive-portal redirection.
//   4. Advertise mDNS so http://bombman.local works on the AP subnet.
//   5. Initialise the pure-C engine (Game state, default mode from NVS).
//   6. Install HTTP routes (game UI + captive probes).
//   7. Install /ws endpoint (binary protocol from proto.h).
//   8. Spawn the 30 Hz game-tick task (drives bots, encodes STATE, broadcasts).
//
// loop() handles only the DNS captive responder and WS housekeeping; the
// engine ticks on its own FreeRTOS task so WiFi blips don't drop frames.

#include <Arduino.h>
#include <DNSServer.h>
#include <ESPAsyncWebServer.h>
#include <ESPmDNS.h>
#include <LittleFS.h>
#include <WiFi.h>

#include "Config.h"
#include "Persistence.h"
#include "WebRoutes.h"
#include "WsHub.h"
#include "game_task.h"

extern "C" {
#include "game.h"
#include "bot.h"
}

namespace {

AsyncWebServer server(80);
AsyncWebSocket ws(Config::WS_PATH);
DNSServer      dnsServer;

// The single authoritative engine state. All ticks, all inputs, all bot
// decisions land here. Lives for the whole program; sizeof(Game) is ≈ 3 KB.
Game           g_game = {};

} // anonymous namespace

void setup() {
    Serial.begin(115200);
#if ARDUINO_USB_CDC_ON_BOOT
    // Native USB-Serial/JTAG: never block on a write when no monitor is
    // attached, and give the host up to ~1.5 s to open the port after a
    // reset so the early boot log isn't lost.
    Serial.setTxTimeoutMs(0);
    for (uint32_t t0 = millis(); !Serial && millis() - t0 < 1500; ) { delay(10); }
#endif
    delay(50);
    Serial.println();
    Serial.println("=== Bombman C3 booting ===");

    // ---- NVS ---------------------------------------------------------------
    Persistence::begin();
    const uint8_t startMode = Persistence::loadLastMode(MODE_CLASSIC);

    // ---- LittleFS ----------------------------------------------------------
    if (!LittleFS.begin(/*formatOnFail=*/true, "/littlefs", /*maxOpenFiles=*/10, "littlefs")) {
        Serial.println("[fs] LittleFS mount FAILED even after format");
    } else {
        Serial.printf("[fs] LittleFS mounted (used %u / total %u bytes)\n",
                      (unsigned)LittleFS.usedBytes(),
                      (unsigned)LittleFS.totalBytes());
    }

    // ---- WiFi AP -----------------------------------------------------------
    // The C3 soft-AP can come up before RF calibration finishes if we don't
    // explicitly cycle WIFI_OFF → WIFI_AP and verify softAPIP() matches. Same
    // dance as Maestro; ~5 attempts is always enough.
    WiFi.persistent(false);
    WiFi.setSleep(false);

    const IPAddress apIP(192, 168, 4, 1), apGw(192, 168, 4, 1), apMask(255, 255, 255, 0);
    bool apOk = false;
    for (int attempt = 1; attempt <= 5 && !apOk; ++attempt) {
        WiFi.mode(WIFI_OFF);
        delay(100);
        WiFi.mode(WIFI_AP);
        delay(100);
        WiFi.softAPConfig(apIP, apGw, apMask);
        apOk = WiFi.softAP(Config::AP_SSID,
                           /*psk=*/(strlen(Config::AP_PSK) ? Config::AP_PSK : nullptr),
                           Config::AP_CHANNEL,
                           /*hidden=*/0,
                           Config::MAX_CLIENTS)
               && WiFi.softAPIP() == apIP;
        if (!apOk) {
            Serial.printf("[wifi] softAP attempt %d failed — retrying\n", attempt);
            delay(200);
        }
    }
    if (!apOk) {
        Serial.println("[wifi] softAP() FAILED after retries");
    } else {
        // Cap TX power to ~8.5 dBm: the full ~20 dBm spike at client-associate
        // time can brown out a marginal 5V supply, dropping the AP mid-join.
        WiFi.setTxPower(WIFI_POWER_8_5dBm);
        Serial.printf("[wifi] AP \"%s\" up at %s (max %u clients, txpower %d)\n",
                      Config::AP_SSID,
                      WiFi.softAPIP().toString().c_str(),
                      Config::MAX_CLIENTS,
                      (int)WiFi.getTxPower());
    }

    // ---- Captive DNS -------------------------------------------------------
    if (apOk && Config::CAPTIVE_DNS_ENABLED) {
        dnsServer.setErrorReplyCode(DNSReplyCode::NoError);
        if (!dnsServer.start(53, "*", WiFi.softAPIP())) {
            Serial.println("[dns] DNSServer start FAILED");
        } else {
            Serial.println("[dns] captive DNS responder on UDP/53");
        }
    }

    // ---- mDNS --------------------------------------------------------------
    if (!MDNS.begin(Config::MDNS_HOST)) {
        Serial.println("[mdns] MDNS.begin FAILED");
    } else {
        MDNS.addService("http", "tcp", 80);
        Serial.printf("[mdns] advertising http://%s.local/\n", Config::MDNS_HOST);
    }

    // ---- Engine ------------------------------------------------------------
    // Seed with the chip's hardware RNG so each boot draws a different map
    // layout; lower 32 bits are plenty (the engine xorshift32s onward).
    const uint32_t seed = esp_random();
    game_init(&g_game, startMode, seed);
    Serial.printf("[game] init mode=%u seed=0x%08x\n",
                  (unsigned)startMode, (unsigned)seed);

    // ---- HTTP routes + WS --------------------------------------------------
    WebRoutes::install(server);
    WsHub::install(server, ws, &g_game);

    server.begin();
    Serial.println("[http] server.begin() done");

    // ---- Game tick task ----------------------------------------------------
    GameTask::start(&g_game);

    Serial.println("=== Bombman C3 ready ===");
}

void loop() {
    if (Config::CAPTIVE_DNS_ENABLED) dnsServer.processNextRequest();
    WsHub::tick();
    // Yield to the WiFi/network stack. delay(1) is enough on the single-core C3.
    delay(1);
}
