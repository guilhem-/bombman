// Host-display bootstrap. Big-screen spectator view for the ESP32 captive
// portal: shows an "INVITE PLAYERS" button (QR modal), a live lobby roster,
// the live game when it's running, and an end-of-round MVP card.
//
// We deliberately do NOT send HELLO from this client — the host is a pure
// observer. The server treats any client that never sends HELLO as a
// spectator and forwards STATE + EVENT but not WELCOME.

import { Application, TextureSource } from 'pixi.js';
import './styles.css';
import { Sock } from './net/socket.js';
import { boot } from './game/scene.js';
import { mountMVP } from './ui/mvp.js';
import { mountStreaks } from './ui/streaks.js';
import { makeQR, qrToSVG } from './lib/qrgen.js';
import { OP, EVT, PHASE } from '../shared/opcodes.js';

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// QR modal: hidden by default; opened by the INVITE PLAYERS button. Backdrop
// blur + big centered code + DONE button. Esc / click-outside also close.
function makeQrModal() {
  const joinUrl = `${location.origin}/?p=1`;

  const back = el('div', 'qr-modal qr-modal-hidden');
  back.setAttribute('role', 'dialog');
  back.setAttribute('aria-modal', 'true');

  const panel = el('div', 'qr-modal-panel');
  back.appendChild(panel);

  const qrWrap = el('div', 'qr-modal-qr');
  try {
    const qr = makeQR(joinUrl);
    qrWrap.innerHTML = qrToSVG(qr, { boxPx: 360, quiet: 3 });
  } catch (e) {
    console.error('qr render failed', e);
    qrWrap.textContent = joinUrl;
  }
  panel.appendChild(qrWrap);

  const url = el('div', 'qr-modal-url', joinUrl);
  panel.appendChild(url);

  const done = el('button', 'host-btn host-btn-primary qr-modal-done', 'DONE');
  panel.appendChild(done);

  function open() { back.classList.remove('qr-modal-hidden'); }
  function close() { back.classList.add('qr-modal-hidden'); }

  done.addEventListener('click', close);
  back.addEventListener('click', (ev) => {
    if (ev.target === back) close(); // click outside the panel
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') close();
  });

  return { back, open, close };
}

// Tiny touch-control diagram for the host display (so players watching the
// big screen can see what buttons do what on their phones). NOT shown on
// phones — phones already have the real controls. We mount on host only.
function makeControlsOverlay() {
  const box = el('div', 'host-ctrls host-ctrls-hidden');
  box.innerHTML = `
    <div class="host-ctrls-row"><span class="host-ctrls-key">↑↓←→</span><span class="host-ctrls-lbl">MOVE</span></div>
    <div class="host-ctrls-row"><span class="host-ctrls-key">B</span><span class="host-ctrls-lbl">BOMB</span></div>
    <div class="host-ctrls-row"><span class="host-ctrls-key">K</span><span class="host-ctrls-lbl">KICK/PUNCH</span></div>
  `;
  return box;
}

function buildHostChrome() {
  const ui = document.getElementById('host-ui');
  ui.innerHTML = '';

  // --- Top header
  const header = el('div', 'host-header');
  header.appendChild(el('div', 'host-title', 'BOMBMAN'));
  header.appendChild(el('div', 'host-sub', 'Connect at bombman.local'));
  ui.appendChild(header);

  // --- Center: lobby roster + status (QR lives in the modal now).
  const center = el('div', 'host-center');
  const right = el('div', 'host-center-right');
  const status = el('div', 'host-status', 'WAITING FOR PLAYERS — TAP INVITE');
  right.appendChild(status);
  const roster = el('div', 'host-roster');
  right.appendChild(roster);
  center.appendChild(right);
  ui.appendChild(center);

  // --- Bottom: invite (opens QR modal) + fullscreen + restart.
  const foot = el('div', 'host-foot');

  const inviteBtn = el('button', 'host-btn host-btn-primary host-invite', '📱 INVITE PLAYERS');
  foot.appendChild(inviteBtn);

  const fsBtn = el('button', 'host-btn', 'FULLSCREEN');
  fsBtn.addEventListener('click', () => {
    const root = document.documentElement;
    if (!document.fullscreenElement) root.requestFullscreen?.();
    else document.exitFullscreen?.();
  });
  foot.appendChild(fsBtn);

  const restartBtn = el('button', 'host-btn', 'RESTART');
  restartBtn.addEventListener('click', () => {
    document.body.classList.remove('host-playing');
    status.textContent = 'WAITING FOR PLAYERS — TAP INVITE';
  });
  foot.appendChild(restartBtn);

  // "Show controls overlay" toggle, default on. Visibility is also gated
  // on PHASE_CHANGE → MATCH below.
  const ctrlsToggleLbl = el('label', 'host-ctrls-toggle');
  const ctrlsToggle = document.createElement('input');
  ctrlsToggle.type = 'checkbox';
  ctrlsToggle.checked = true;
  ctrlsToggleLbl.appendChild(ctrlsToggle);
  ctrlsToggleLbl.appendChild(document.createTextNode(' Show controls overlay'));
  foot.appendChild(ctrlsToggleLbl);

  ui.appendChild(foot);

  // Space-bar also triggers restart.
  window.addEventListener('keydown', (ev) => {
    if (ev.code === 'Space') restartBtn.click();
  });

  return { roster, status, inviteBtn, ctrlsToggle };
}

// HUD chip showing round / wins summary while a match is live. Replaces the
// big lobby chrome that's hidden once the match starts.
function makeMatchHud() {
  const chip = el('div', 'host-match-hud host-match-hud-hidden');
  chip.innerHTML = `<span class="host-mh-round">ROUND 1</span><span class="host-mh-wins"></span>`;
  return chip;
}

async function main() {
  // Orientation: host is always landscape.
  document.body.classList.add('orient-landscape');
  TextureSource.defaultOptions.scaleMode = 'nearest';

  const app = new Application();
  await app.init({
    resizeTo: window,
    background: '#0a0a0a',
    antialias: false,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
  });

  const stageEl = document.getElementById('stage');
  if (stageEl && stageEl.parentNode) {
    stageEl.parentNode.replaceChild(app.canvas, stageEl);
    app.canvas.id = 'stage';
  }

  const { roster, status, inviteBtn, ctrlsToggle } = buildHostChrome();

  const qrModal = makeQrModal();
  document.body.appendChild(qrModal.back);
  inviteBtn.addEventListener('click', qrModal.open);

  const ctrlsOverlay = makeControlsOverlay();
  document.getElementById('host-ui').appendChild(ctrlsOverlay);
  ctrlsToggle.addEventListener('change', () => {
    ctrlsOverlay.dataset.userOn = ctrlsToggle.checked ? '1' : '0';
    syncCtrlsVisibility();
  });
  ctrlsOverlay.dataset.userOn = '1';

  const matchHud = makeMatchHud();
  document.getElementById('host-ui').appendChild(matchHud);

  // Connect (spectator: no HELLO sent). The Sock class auto-replays a
  // cached HELLO on reconnect; that's the right thing for player tabs but
  // would turn the host into a phantom player. Clear the cache up front so
  // a reconnect on this tab cannot accidentally join the match.
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new Sock();
  if (typeof sock.clearHelloCache === 'function') sock.clearHelloCache();
  sock.connect(`${wsProto}//${location.host}/ws`);

  // Boot the scene so we can render the game when it starts. The server
  // doesn't reply to a missing HELLO with WELCOME, so world.localPid stays
  // at -1, which means no camera follow — exactly what we want.
  const scene = await boot(app, sock);

  // Mount engagement overlays in host scope (every player's streaks show).
  mountStreaks(sock, scene, { scope: 'host' });
  mountMVP(sock, scene, { nameLookup: (id) => `P${(id | 0) + 1}` });

  // Phase tracking — host swaps between lobby chrome and match HUD on
  // PHASE_CHANGE events. STATE is no longer used to infer phase.
  let curPhase = PHASE.LOBBY;

  function syncCtrlsVisibility() {
    const wantOn = (ctrlsOverlay.dataset.userOn === '1') && (curPhase === PHASE.MATCH);
    ctrlsOverlay.classList.toggle('host-ctrls-hidden', !wantOn);
  }

  function applyPhase(phase) {
    curPhase = phase;
    if (phase === PHASE.MATCH) {
      document.body.classList.add('host-playing');
      matchHud.classList.remove('host-match-hud-hidden');
      qrModal.close();
    } else if (phase === PHASE.LOBBY || phase === PHASE.MATCH_END) {
      document.body.classList.remove('host-playing');
      matchHud.classList.add('host-match-hud-hidden');
      if (phase === PHASE.LOBBY) {
        status.textContent = 'WAITING FOR PLAYERS — TAP INVITE';
      } else {
        status.textContent = 'MATCH OVER';
      }
    } else if (phase === PHASE.COUNTDOWN) {
      status.textContent = 'STARTING...';
    } else if (phase === PHASE.ROUND_END) {
      status.textContent = 'ROUND OVER';
    }
    syncCtrlsVisibility();
  }

  sock.on(OP.EVENT, (payload) => {
    if (!payload || payload.length < 2) return;
    if (payload[0] !== EVT.PHASE_CHANGE) return;
    applyPhase(payload[1]);
  });

  // Roster from STATE — still useful to show who's connected pre-match.
  let playerCount = 0;
  sock.on(OP.STATE, (payload) => {
    if (!payload || payload.length < 3) return;
    const n = payload[2];
    if (n !== playerCount) {
      playerCount = n;
      renderRoster(roster, n);
    }
    // Refresh wins chip while a match is live.
    if (curPhase === PHASE.MATCH && playerCount > 0) {
      const wins = matchHud.querySelector('.host-mh-wins');
      if (wins) wins.textContent = `${n} ALIVE`;
    }
  });

  applyPhase(PHASE.LOBBY);
}

function renderRoster(rosterEl, n) {
  rosterEl.innerHTML = '';
  const COLORS = [
    '#e74c3c', '#3498db', '#2ecc71', '#f1c40f',
    '#9b59b6', '#1abc9c', '#e67e22', '#ecf0f1',
  ];
  for (let i = 0; i < n; i++) {
    const card = document.createElement('div');
    card.className = 'host-pcard';
    const dot = document.createElement('span');
    dot.className = 'host-pcard-dot';
    dot.style.background = COLORS[i & 7];
    const name = document.createElement('span');
    name.className = 'host-pcard-name';
    name.textContent = `P${i + 1}`;
    card.append(dot, name);
    rosterEl.appendChild(card);
  }
}

main().catch((err) => console.error('host boot failed', err));
