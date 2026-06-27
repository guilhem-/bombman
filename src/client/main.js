// Client bootstrap.
//   1. detect orientation, wire CSS class
//   2. play welcome splash + show lobby
//   3. when JOIN succeeds, boot the scene + HUD + controls + engagement
//   4. watch for disconnect, show "reconnecting..." overlay + toast on rejoin

import { Application, TextureSource } from 'pixi.js';
import './styles.css';
import { Sock, toast } from './net/socket.js';
import { boot } from './game/scene.js';
import { mountHUD } from './ui/hud.js';
import { mountFxHud } from './ui/fx_hud.js';
import { mountControls } from './ui/controls.js';
import { showLobby } from './ui/lobby.js';
import { showReady } from './ui/ready.js';
import { onOrientChange } from './ui/orient.js';
import { playWelcome } from './ui/welcome.js';
import { mountStreaks } from './ui/streaks.js';
import { mountMVP } from './ui/mvp.js';
import { Audio } from './audio.js';
import { irisWipe } from './ui/transitions.js';
import { OP, EVT, PHASE } from '../shared/opcodes.js';
import { record as recordSession } from './util/session_scores.js';

function splash(show, text = 'Loading...') {
  let el = document.getElementById('splash');
  if (show) {
    if (!el) {
      el = document.createElement('div');
      el.id = 'splash';
      el.className = 'splash';
      el.innerHTML = `<div class="splash-logo">BOMBMAN</div><div class="splash-msg"></div>`;
      document.body.appendChild(el);
    }
    el.querySelector('.splash-msg').textContent = text;
  } else if (el) {
    el.remove();
  }
}

function reconnectOverlay(show) {
  let el = document.getElementById('reconnect');
  if (show) {
    if (!el) {
      el = document.createElement('div');
      el.id = 'reconnect';
      el.className = 'reconnect';
      el.textContent = 'Reconnecting...';
      document.body.appendChild(el);
    }
  } else if (el) {
    el.remove();
  }
}

async function main() {
  splash(true, 'Booting...');

  // Orientation: drive a body class so CSS can flip layout for portrait.
  onOrientChange((mode) => {
    document.body.classList.toggle('orient-portrait', mode === 'portrait');
    document.body.classList.toggle('orient-landscape', mode === 'landscape');
  });

  // Global pixel-art defaults — applied before any Texture is constructed.
  TextureSource.defaultOptions.scaleMode = 'nearest';

  // Pixi v8 app: async init.
  const app = new Application();
  await app.init({
    resizeTo: window,
    background: '#3a4050',  /* lighter stage so bombs and walls stand out */
    antialias: false,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
  });

  // Mount canvas, replacing the placeholder <canvas id="stage">.
  const stageEl = document.getElementById('stage');
  if (stageEl && stageEl.parentNode) {
    stageEl.parentNode.replaceChild(app.canvas, stageEl);
    app.canvas.id = 'stage';
  } else {
    document.body.appendChild(app.canvas);
  }

  // Audio: unlock on first gesture so iOS doesn't keep things suspended.
  Audio.unlockOnFirstTouch();

  // FPS-adaptive low-FX gate. Mirror snake/web/app.js's EMA-smoothed FPS
  // probe: drop decorative effects when sustained framerate goes under 25,
  // re-enable above 35 (hysteresis avoids flapping).
  window.bombmanLowFx = false;
  let _fpsEMA = 60;
  app.ticker.add(() => {
    const dt = app.ticker.deltaMS;
    if (dt > 0 && dt < 1000) {
      _fpsEMA += (1000 / dt - _fpsEMA) * 0.1;
      if (!window.bombmanLowFx && _fpsEMA < 25) window.bombmanLowFx = true;
      else if (window.bombmanLowFx && _fpsEMA > 35) window.bombmanLowFx = false;
    }
  });

  // Networking.
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new Sock();
  sock.connect(`${wsProto}//${location.host}/ws`);
  sock.on('__close__', () => reconnectOverlay(true));
  sock.on('__open__',  () => reconnectOverlay(false));
  sock.on('__reconnected__', () => toast('Reconnected'));

  splash(false);

  // Animated welcome — runs over the empty stage. Skipped if user re-enters
  // via the lobby in the same session (we won't see this code path twice).
  await playWelcome();

  // Lobby ambience starts as soon as the audio context will permit it.
  Audio.playMusicCrossfade('lobby', 400);

  // Boot scene only on PHASE_CHANGE → MATCH. Flow is:
  //   showLobby (pre-HELLO) → onJoin(identity) → showReady (post-WELCOME)
  //     → onMatchStart(pid) → boot scene + HUDs + controls
  // After MATCH_END → LOBBY the scene stays mounted (only one boot per
  // session) and we re-mount showReady on top so the player can re-ready
  // for the next match.
  let started = false;
  let readyUi = null; // active showReady() handle so we can re-mount cleanly
  async function bootMatch(_pid) {
    if (started) return; // PHASE_CHANGE → MATCH may fire again on rematch
    started = true;
    splash(true, 'Loading sprites...');
    const scene = await boot(app, sock);
    splash(false);

    const hud = mountHUD(app, sock, scene);
    const fxHud = mountFxHud(app, scene, hud);
    if (scene && scene.setHudApi) scene.setHudApi(fxHud);
    mountControls(sock);
    mountStreaks(sock, scene, { scope: 'player' });
    mountMVP(sock, scene);
    // Soft swap into match music; scene.js handles per-mode tracks on
    // WELCOME and music re-cues on ROUND_END.
    Audio.playMusicCrossfade('classic', 700);
    // Iris-in over the freshly-mounted scene so the join feels framed.
    irisWipe(500, 'in').catch(() => {});
  }

  // Track round wins per-pid so we can credit the match winner by name on
  // MATCH_END. Names live in the lobby/ready stage; we snapshot identity
  // when WELCOME lands and learn the rest from STATE on player slots.
  const roundWinsByPid = new Map();
  let lastIdentity = null;
  sock.on(OP.EVENT, (payload) => {
    if (!payload || payload.length < 1) return;
    const kind = payload[0];
    if (kind === EVT.ROUND_END) {
      const winnerPid = payload.length >= 2 ? payload[1] : -1;
      if (winnerPid >= 0) roundWinsByPid.set(winnerPid, (roundWinsByPid.get(winnerPid) || 0) + 1);
    } else if (kind === EVT.PHASE_CHANGE && payload[1] === PHASE.MATCH_END) {
      // Pick the pid with the most round wins; credit by name if we know it.
      let bestPid = -1, bestN = -1;
      for (const [pid, n] of roundWinsByPid) {
        if (n > bestN) { bestN = n; bestPid = pid; }
      }
      const name = lastIdentity && lastIdentity.pid === bestPid
        ? lastIdentity.name
        : `P${bestPid + 1}`;  // 1-indexed: P0 reads as "no player"
      if (bestPid >= 0) recordSession(name);
      roundWinsByPid.clear();
    } else if (kind === EVT.PHASE_CHANGE && payload[1] === PHASE.LOBBY) {
      roundWinsByPid.clear();
      // Match over — server cleared bots + ready flags and bounced us back
      // to LOBBY. Trying to overlay a fresh showReady on top of the existing
      // scene was fragile (the MVP card was still up and silently ate every
      // click; the alone-ready buttons were dead). Cleanest reset is a full
      // page reload: the cached HELLO in localStorage auto-rebinds us to
      // the same slot on reconnect, and we land back in the full pre-lobby
      // (name + colour + mode + bot config) ready to set up a fresh match.
      if (started) {
        try { location.reload(); } catch (_) { /* noop */ }
      }
    }
  });

  showLobby(sock, (identity) => {
    lastIdentity = identity;
    readyUi = showReady(sock, identity, (pid) => {
      readyUi = null;
      bootMatch(pid);
    });
  });
}

main().catch((err) => {
  console.error('boot failed', err);
  splash(true, 'Boot failed — check console');
});
