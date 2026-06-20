// Bombman C3 — NVS persistence implementation.
//
// Tiny: one namespace ("bombman"), two scalar keys. We don't bother with a
// hashed-key scheme like Maestro's player profiles — there's no per-client
// state to remember (clients are anonymous players who type a name each
// session).

#include "Persistence.h"

#include <Preferences.h>
#include <nvs_flash.h>

namespace Persistence {

namespace {

constexpr const char* NS = "bombman";
bool s_began = false;

} // anonymous namespace

void begin() {
    if (s_began) return;
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        nvs_flash_init();
    }
    s_began = true;
}

uint8_t loadLastMode(uint8_t fallback) {
    begin();
    Preferences p;
    if (!p.begin(NS, /*readOnly=*/true)) return fallback;
    const uint8_t m = p.getUChar("mode", fallback);
    p.end();
    return m;
}

bool saveLastMode(uint8_t mode) {
    begin();
    Preferences p;
    if (!p.begin(NS, /*readOnly=*/false)) return false;
    p.putUChar("mode", mode);
    p.end();
    return true;
}

uint16_t loadHighScore() {
    begin();
    Preferences p;
    if (!p.begin(NS, /*readOnly=*/true)) return 0;
    const uint16_t s = p.getUShort("high", 0);
    p.end();
    return s;
}

bool saveHighScore(uint16_t wins) {
    begin();
    Preferences p;
    if (!p.begin(NS, /*readOnly=*/false)) return false;
    p.putUShort("high", wins);
    p.end();
    return true;
}

bool clearAll() {
    begin();
    Preferences p;
    if (!p.begin(NS, /*readOnly=*/false)) return false;
    p.clear();
    p.end();
    return true;
}

} // namespace Persistence
