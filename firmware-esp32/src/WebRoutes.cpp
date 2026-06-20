// Bombman C3 — HTTP route table.
//
// Captive-portal flow: a freshly-joined phone's OS connectivity probes are
// REDIRECTED to http://192.168.4.1/ so the captive "Sign in to network" sheet
// pops automatically and lands on index.html. The vite-built client bundle
// is served from LittleFS; index.html auto-selects the player or host UI by
// viewport width.
//
// Static assets are cached aggressively (public, max-age=86400) so reloading
// during a multi-round session doesn't re-fetch the sprite sheets and audio
// over the soft-AP — only the HTML shells use no-cache so a firmware reflash
// (which may bump JS hashes) is picked up on the next reload.

#include "WebRoutes.h"

#include "Config.h"

#include <Arduino.h>
#include <LittleFS.h>

namespace WebRoutes {

namespace {

// Inline placeholder served when the LittleFS bundle hasn't been uploaded yet
// (typical between `pio run -t upload` and `pio run -t uploadfs`).
const char PLACEHOLDER_HTML[] PROGMEM = R"HTML(<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Bombman C3</title>
  <style>
    body { font-family: -apple-system, system-ui, sans-serif;
           margin: 0; padding: 2rem; background: #1a0f0f; color: #eee; }
    h1   { color: #ff8b40; margin-top: 0; }
    code { background: #2a1818; padding: 0.15em 0.4em; border-radius: 4px;
           color: #ffd76b; }
    p    { line-height: 1.5; }
  </style>
</head>
<body>
  <h1>Bombman C3</h1>
  <p>The firmware is running, but the game bundle hasn't been uploaded to LittleFS yet.</p>
  <p>From the project root: <code>npm run build</code> then <code>pio run -t uploadfs</code>.</p>
  <p>Then reload this page.</p>
</body>
</html>
)HTML";

const char* AP_ROOT_URL = "http://192.168.4.1/";

bool isLocalHost(AsyncWebServerRequest* request) {
    if (!request->hasHeader("Host")) return true;
    const String host = request->header("Host");
    return host.startsWith("192.168.4.1") ||
           host.equalsIgnoreCase(String(Config::MDNS_HOST) + ".local");
}

void logHttp(AsyncWebServerRequest* request, const char* verdict) {
    Serial.printf("[http] %-4s %s%s  from %s  -> %s\n",
                  request->methodToString(),
                  request->host().c_str(),
                  request->url().c_str(),
                  request->client()->remoteIP().toString().c_str(),
                  verdict);
}

// Connectivity-probe responder: redirect to the game URL so the OS pops the
// captive sheet straight onto the lobby. No two-step "Connected → Continue"
// landing here — Bombman is a kiosk, every joiner is a player. The CNA will
// re-probe a few times until it gives up and releases the adapter; that's
// fine on an air-gapped AP since the game UI itself opens immediately.
void redirectToApp(AsyncWebServerRequest* request, const char* tag) {
    logHttp(request, tag);
    request->redirect(AP_ROOT_URL);
}

void serveIndexOrPlaceholder(AsyncWebServerRequest* request) {
    const char* path = "/index.html";
    logHttp(request, LittleFS.exists(path) ? "index.html" : "placeholder");
    AsyncWebServerResponse* res =
        LittleFS.exists(path)
            ? request->beginResponse(LittleFS, path, "text/html")
            : request->beginResponse_P(200, "text/html", PLACEHOLDER_HTML);
    res->addHeader("Cache-Control", "no-cache");
    request->send(res);
}

} // anonymous namespace

void install(AsyncWebServer& server) {
    server.on("/", HTTP_GET, serveIndexOrPlaceholder);

    // Captive-portal connectivity probes. All redirect to the app root so the
    // OS sheet lands on the game. DNS wildcards every domain to us, so the
    // path alone is enough to recognise the probe variants.
    server.on("/generate_204",          HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(Android)"); });
    server.on("/gen_204",               HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(Android-old)"); });
    server.on("/hotspot-detect.html",   HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(iOS)"); });
    server.on("/library/test/success.html", HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(iOS-legacy)"); });
    server.on("/success.txt",           HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(Firefox)"); });
    server.on("/connecttest.txt",       HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(Windows)"); });
    server.on("/ncsi.txt",              HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(NCSI)"); });
    server.on("/redirect",              HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(Win-fb)"); });
    server.on("/fwlink",                HTTP_GET, [](AsyncWebServerRequest* r){ redirectToApp(r, "probe(fwlink)"); });

    // Static asset tree. setDefaultFile("index.html") makes "/" via this
    // handler resolve to index.html, but our explicit "/" handler above takes
    // precedence and is the one that swaps in the placeholder when LittleFS
    // is empty. The cache header is set per-extension by the lambda.
    server.serveStatic("/", LittleFS, "/")
          .setDefaultFile("index.html")
          .setCacheControl("public, max-age=86400");

    // 404 fallback. Off-host requests (any unrecognised hostname — DNS
    // wildcards every domain to us) are OS/app connectivity probes: redirect
    // to the captive root. On-host unknown paths get a plain 404.
    server.onNotFound([](AsyncWebServerRequest* req) {
        if (!isLocalHost(req)) {
            redirectToApp(req, "off-host -> app");
            return;
        }
        logHttp(req, "404");
        req->send(404, "text/plain", "Not found");
    });

    Serial.println("[http] routes installed");
}

} // namespace WebRoutes
