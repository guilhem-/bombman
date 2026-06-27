// Ready-up view — the lobby card morphs into this once WELCOME has been
// received. Holds the same card chrome (name + color summary) and adds a
// big "READY" toggle button. The server only starts the countdown once all
// connected humans have toggled READY.
//
// We send the ready bit on INPUT bit 6 (IN_BIT.READY). Edge-triggered:
// we emit twice on a press — once with the bit set, once cleared — only
// when the boolean flips. The server stores `p->ready = (bits >> 6) & 1`
// in PHASE_LOBBY only, so spurious INPUTs during PLAYING can't toggle it.
//
// Subscribes to PHASE_CHANGE: COUNTDOWN renders a big 3/2/1 overlay,
// MATCH dismisses everything and hands off via onMatchStart().

import { OP, EVT, PHASE, IN_BIT, LOBBY_CMD } from '../../shared/opcodes.js';
import { parseLobbyRoster, renderRoster, sendLobbyCmd } from './roster.js';

const COLORS = [
  '#e74c3c', '#3498db', '#2ecc71', '#f1c40f',
  '#9b59b6', '#1abc9c', '#e67e22', '#ecf0f1',
];

/**
 * @param {Sock} sock      websocket wrapper
 * @param {{pid:number, name:string, color:number}} identity local-player snapshot
 * @param {(pid:number) => void} onMatchStart called on PHASE_CHANGE → MATCH
 * @returns {{close: () => void}}
 */
export function showReady(sock, identity, onMatchStart) {
  const host = document.getElementById('overlay') || document.body;

  const wrap = document.createElement('div');
  wrap.className = 'lobby ready-wrap';

  const card = document.createElement('div');
  card.className = 'lobby-card ready-card';
  wrap.appendChild(card);

  const title = document.createElement('h1');
  title.className = 'lobby-title';
  title.textContent = 'READY?';
  card.appendChild(title);

  // Name + color summary row.
  const summary = document.createElement('div');
  summary.className = 'ready-summary';
  const dot = document.createElement('span');
  dot.className = 'ready-dot';
  dot.style.background = COLORS[identity.color & 7];
  summary.appendChild(dot);
  const nm = document.createElement('span');
  nm.className = 'ready-name';
  nm.textContent = identity.name || `P${identity.pid + 1}`;
  summary.appendChild(nm);
  card.appendChild(summary);

  // "Waiting for N players to ready up" hint, driven by LOBBY_ROSTER.
  const waitMsg = document.createElement('div');
  waitMsg.className = 'ready-wait';
  waitMsg.textContent = 'Waiting for 0 players to ready up';
  card.appendChild(waitMsg);

  // Mirror the lobby roster so the player can see WHO they're waiting on
  // (humans still need to ✓; bots arrive pre-ready).
  const rosterLabel = document.createElement('label');
  rosterLabel.className = 'ready-roster-label';
  rosterLabel.textContent = 'Roster';
  card.appendChild(rosterLabel);
  const rosterHost = document.createElement('div');
  rosterHost.className = 'roster-list ready-roster';
  rosterHost.textContent = 'Waiting for room...';
  rosterHost.classList.add('roster-empty');
  card.appendChild(rosterHost);

  // Big READY toggle.
  const btn = document.createElement('button');
  btn.className = 'ready-btn';
  btn.textContent = 'READY';
  card.appendChild(btn);

  // Lone-player escape hatch — only visible when the roster has just the
  // local human. Clicking adds one Average bot via LOBBY_CMD so the player
  // can actually start a round without going back to the lobby screen.
  // The user's previous flow trapped them here: the lobby's "+ ADD BOT"
  // button disappeared after JOIN was tapped, leaving no way to populate
  // the room from this card.
  const aloneActions = document.createElement('div');
  aloneActions.className = 'ready-alone-actions';
  aloneActions.style.display = 'none';
  const addBotBtn = document.createElement('button');
  addBotBtn.type = 'button';
  addBotBtn.className = 'ready-add-bot';
  addBotBtn.textContent = '+ ADD A BOT';
  addBotBtn.addEventListener('click', () => {
    sendLobbyCmd(sock, LOBBY_CMD.ADD_BOT, 1);  // Average difficulty
  });
  aloneActions.appendChild(addBotBtn);
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'ready-back';
  backBtn.textContent = 'BACK';
  backBtn.addEventListener('click', () => {
    // Force a full reload so the server drops us from LOBBY (we re-enter
    // the lobby card and can reconfigure name / mode / bots). The HELLO
    // cache lives in localStorage so the rejoin auto-fills.
    location.reload();
  });
  aloneActions.appendChild(backBtn);
  card.appendChild(aloneActions);

  host.appendChild(wrap);

  let isReady = false;
  let lastBits = 0; // ready bit only — we OR with whatever the controls layer is sending elsewhere.

  function emitReadyBit() {
    // Only the READY bit toggles in this view; movement controls aren't
    // mounted yet (main.js calls mountControls AFTER PHASE_CHANGE→MATCH),
    // so we can send `IN_BIT.READY` directly without stepping on bits 0..5.
    const bits = isReady ? IN_BIT.READY : 0;
    if (bits === lastBits) return;
    lastBits = bits;
    sock.emit(OP.INPUT, bits & 0x7f);
  }

  btn.addEventListener('click', () => {
    // A lone player can never win or lose — server refuses to start the
    // round in that case. Block the toggle and tell the user how to fix it
    // rather than silently leaving them stuck on this screen.
    if (lastRoster.length <= 1 && !isReady) {
      flashLonely();
      return;
    }
    isReady = !isReady;
    btn.classList.toggle('ready-on', isReady);
    btn.textContent = isReady ? 'WAITING...' : 'READY';
    emitReadyBit();
    refreshWait();
  });

  // LOBBY_ROSTER drives the headline AND renders the roster underneath, so
  // the player can see WHO they're waiting on (bots arrive ✓ pre-ready).
  let lastRoster = [];
  function flashLonely() {
    waitMsg.textContent = 'Add at least one bot from the lobby — you can\'t play alone';
    waitMsg.classList.remove('ready-wait-warn');
    void waitMsg.offsetWidth;
    waitMsg.classList.add('ready-wait-warn');
  }
  function refreshWait() {
    const humans = lastRoster.filter(r => !r.isBot);
    const humansWaiting = humans.filter(r => !r.ready).length;
    if (lastRoster.length <= 1) {
      // Alone in the lobby — explicit guidance trumps the generic wait msg.
      waitMsg.textContent = 'Add at least one bot — you can\'t play alone';
      waitMsg.classList.add('ready-wait-warn');
      btn.disabled = true;
      btn.classList.add('ready-disabled');
      aloneActions.style.display = 'flex';
      return;
    }
    btn.disabled = false;
    btn.classList.remove('ready-disabled');
    waitMsg.classList.remove('ready-wait-warn');
    aloneActions.style.display = 'none';
    if (isReady) {
      const others = humansWaiting - (humans.find(r => r.pid === identity.pid && !r.ready) ? 1 : 0);
      waitMsg.textContent = humansWaiting === 0
        ? 'Everyone ready — starting...'
        : `Waiting for ${humansWaiting} player${humansWaiting === 1 ? '' : 's'} to ready up`;
      void others;
    } else {
      waitMsg.textContent = `Waiting for ${humansWaiting} player${humansWaiting === 1 ? '' : 's'} to ready up`;
    }
  }
  function applyRoster(payload) {
    if (!payload || payload.length < 2) return;
    if (payload[0] !== EVT.LOBBY_ROSTER) return;
    const roster = parseLobbyRoster(payload);
    if (!roster) return;
    lastRoster = roster;
    renderRoster(rosterHost, roster, identity.pid, sock);
    refreshWait();
  }
  // Replay the cached roster (sock may have received it before this mount).
  if (typeof sock.getLast === 'function') {
    applyRoster(sock.getLast(OP.EVENT, EVT.LOBBY_ROSTER));
  }
  const unsubRoster = sock.on(OP.EVENT, applyRoster);

  // PHASE_CHANGE: render countdown numbers, then hand off on MATCH.
  let cdOverlay = null;
  function showCountdown(secs) {
    if (!cdOverlay) {
      cdOverlay = document.createElement('div');
      cdOverlay.className = 'ready-countdown';
      host.appendChild(cdOverlay);
    }
    cdOverlay.textContent = String(secs);
    cdOverlay.classList.remove('ready-cd-pop');
    // restart animation
    void cdOverlay.offsetWidth;
    cdOverlay.classList.add('ready-cd-pop');
  }
  function clearCountdown() {
    if (cdOverlay) { cdOverlay.remove(); cdOverlay = null; }
  }

  let bootKickedOff = false;
  const unsubEvt = sock.on(OP.EVENT, (payload) => {
    if (!payload || payload.length < 2) return;
    if (payload[0] !== EVT.PHASE_CHANGE) return;
    const phase = payload[1];
    const secs  = payload.length > 2 ? payload[2] : 0;
    if (phase === PHASE.COUNTDOWN) {
      // Hide the card AND drop the dim backdrop so the level + players are
      // visible UNDER the countdown number. The .ready-countdown overlay is
      // appended directly to host (separate from the wrap) so the number
      // still floats above. Also kick off bootMatch() now so the atlas has a
      // head start and the scene is painted by the time COUNTDOWN ends —
      // before this change the scene didn't boot until PHASE.MATCH and the
      // user saw blank tiles for the first second of play while sprites
      // loaded asynchronously.
      card.style.display = 'none';
      wrap.style.background = 'transparent';
      showCountdown(secs || 3);
      if (!bootKickedOff) {
        bootKickedOff = true;
        try { onMatchStart(identity.pid); } catch (e) { console.error('onMatchStart', e); }
      }
    } else if (phase === PHASE.MATCH) {
      // Scene was already booted on COUNTDOWN (or is a no-op on rematch).
      // All we need to do now is tear down the overlay so HUD / controls /
      // canvas are unobstructed.
      cleanup();
    } else if (phase === PHASE.LOBBY) {
      // Server reset after MATCH_END — re-show the card and clear our ready bit.
      // Restore the dim backdrop too (we may have nuked it on a prior
      // COUNTDOWN transition that then ended the match without our overlay
      // tearing down — defensive).
      card.style.display = '';
      wrap.style.background = '';
      clearCountdown();
      isReady = false;
      lastBits = 0;
      btn.classList.remove('ready-on');
      btn.textContent = 'READY';
    }
  });

  function cleanup() {
    unsubRoster();
    unsubEvt();
    clearCountdown();
    wrap.remove();
  }

  return { close: cleanup };
}
