// Pre-game lobby — pure DOM. Easier to type into than a Pixi text input,
// and we want to show the lobby before any sprites are loaded.
//
// Sends OP.HELLO once the user taps JOIN. The wire format is:
//   [u8 op=0x01][u8 nameLen][nameLen UTF-8 bytes][u8 color 0..7][u8 mode 0..3][u8 flags]
//
// Trailing `flags` byte is a proposed protocol extension; legacy servers
// will read just the first two trailing bytes and ignore the rest. Bit 0
// = "Practice vs AI" (server should pad the room with bots).
//
// URL pre-fill: ?name=alice&color=3&mode=1 (intended for QR-code joins).
// QUICK JOIN: picks a fun random name and emits HELLO immediately.

import { OP, EVT, PHASE, LOBBY_CMD } from '../../shared/opcodes.js';
import { MODE } from '../../shared/modes.js';
import { read as readScores } from '../util/session_scores.js';
import { parseLobbyRoster, renderRoster, sendLobbyCmd } from './roster.js';
import { AMBIANCES, THEME_PREF_KEY, getThemePref, setThemePref } from '../game/ambiance.js';

const COLORS = [
  '#e74c3c', '#3498db', '#2ecc71', '#f1c40f',
  '#9b59b6', '#1abc9c', '#e67e22', '#ecf0f1',
];

const MODE_OPTIONS = [
  { id: MODE.CLASSIC,        label: 'Classic (Best of 3)' },
  { id: MODE.BATTLE_ROYALE,  label: 'Battle Royale (Best of 5)' },
  { id: MODE.LEGACY,         label: 'Legacy (1985 ruleset)' },
  { id: MODE.FUN,            label: 'Fun (wild pickups)' },
];

const QUICK_NAMES = [
  'Boom', 'Fuse', 'Spark', 'Blaze', 'Crater', 'Wick',
  'Fizz', 'Dynamo', 'Cinder', 'Kaboom', 'Flicker', 'Smoke',
];

// HELLO flag bits (proposed extension).
export const HELLO_FLAG = {
  PRACTICE_VS_AI: 1 << 0,
};

function readQuery() {
  try {
    const q = new URLSearchParams(location.search);
    return {
      name: (q.get('name') || '').slice(0, 12),
      color: Math.max(0, Math.min(7, parseInt(q.get('color') || '0', 10) || 0)),
      mode: Math.max(0, Math.min(3, parseInt(q.get('mode') || '0', 10) || 0)),
    };
  } catch (_) {
    return { name: '', color: 0, mode: 0 };
  }
}

// Pull cached identity from socket's localStorage so returning users see
// their last name + color pre-selected without retyping.
function readLastIdentity() {
  try {
    const raw = localStorage.getItem('bombman.hello.v1');
    if (!raw) return null;
    const o = JSON.parse(raw);
    return {
      name: String(o.name || '').slice(0, 12),
      color: (o.color | 0) & 7,
      mode: (o.mode | 0) & 3,
      flags: (o.flags | 0) & 0xff,
    };
  } catch (_) { return null; }
}

export function showLobby(sock, onJoin) {
  const host = document.getElementById('overlay') || document.body;

  const wrap = document.createElement('div');
  wrap.className = 'lobby';

  const card = document.createElement('div');
  card.className = 'lobby-card';
  wrap.appendChild(card);

  const h = document.createElement('h1');
  h.textContent = 'BOMBMAN';
  h.className = 'lobby-title';
  card.appendChild(h);

  // ---- name input ----
  const labelName = document.createElement('label');
  labelName.textContent = 'Name';
  card.appendChild(labelName);
  const name = document.createElement('input');
  name.type = 'text';
  name.maxLength = 12;
  name.placeholder = 'player';
  card.appendChild(name);

  // ---- colour swatches ----
  const labelColor = document.createElement('label');
  labelColor.textContent = 'Color';
  card.appendChild(labelColor);
  const swatches = document.createElement('div');
  swatches.className = 'lobby-swatches';
  card.appendChild(swatches);
  let chosenColor = 0;
  const swatchEls = COLORS.map((hex, i) => {
    const b = document.createElement('button');
    b.className = 'lobby-swatch';
    b.style.background = hex;
    b.setAttribute('aria-label', `Color ${i}`);
    b.addEventListener('click', () => {
      chosenColor = i;
      for (const s of swatchEls) s.classList.remove('selected');
      b.classList.add('selected');
    });
    swatches.appendChild(b);
    return b;
  });

  // ---- mode select ----
  const labelMode = document.createElement('label');
  labelMode.textContent = 'Mode';
  card.appendChild(labelMode);
  const mode = document.createElement('select');
  mode.className = 'lobby-mode';
  for (const m of MODE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(m.id);
    opt.textContent = m.label;
    mode.appendChild(opt);
  }
  card.appendChild(mode);

  // ---- Theme (level ambiance) select ----
  // Pure-visual choice: tints the tile sprites per round (see ambiance.js).
  // Defaults to 'random' which keeps the existing per-round derivation; any
  // specific theme pins every round of the match to that look. Persisted to
  // localStorage so it survives the post-match reload — scene.js reads the
  // same key when picking the per-round ambiance.
  const labelTheme = document.createElement('label');
  labelTheme.textContent = 'Level theme';
  card.appendChild(labelTheme);
  const theme = document.createElement('select');
  theme.className = 'lobby-mode';
  {
    const optRand = document.createElement('option');
    optRand.value = 'random';
    optRand.textContent = '🎲 Random each round';
    theme.appendChild(optRand);
    for (const a of AMBIANCES) {
      const o = document.createElement('option');
      o.value = a.name;
      o.textContent = a.label;
      theme.appendChild(o);
    }
  }
  theme.value = getThemePref();  /* 'random' on first visit, persisted thereafter */
  card.appendChild(theme);
  theme.addEventListener('change', () => setThemePref(theme.value));

  // ---- Practice vs AI toggle ----
  const aiRow = document.createElement('label');
  aiRow.className = 'lobby-toggle';
  const aiCheck = document.createElement('input');
  aiCheck.type = 'checkbox';
  aiRow.appendChild(aiCheck);
  const aiLabel = document.createElement('span');
  aiLabel.textContent = 'Practice vs AI';
  aiRow.appendChild(aiLabel);
  card.appendChild(aiRow);

  // ---- ROSTER (who's in the room + ready state) ----
  const rosterLabel = document.createElement('label');
  rosterLabel.textContent = 'Roster';
  card.appendChild(rosterLabel);
  const rosterHost = document.createElement('div');
  rosterHost.className = 'roster-list';
  rosterHost.textContent = 'Waiting for room...';
  rosterHost.classList.add('roster-empty');
  card.appendChild(rosterHost);

  // ---- BOT CONFIG (add / remove / level) ----
  const botRow = document.createElement('div');
  botRow.className = 'bot-row';
  const addBot = document.createElement('button');
  addBot.type = 'button';
  addBot.className = 'bot-add';
  addBot.textContent = '+ ADD BOT';
  const levelSel = document.createElement('select');
  levelSel.className = 'bot-level';
  // 0..3 are fixed tiers (stupid/avg/expert/elite); 4 asks the server to
  // re-roll the tier at each round start. Elite is the new top — trap-bombs
  // enemies within `power+1` BFS distance without needing line of sight.
  for (const [v, lab] of [[0, 'Stupid'], [1, 'Average'], [2, 'Expert'], [3, 'Elite'], [4, 'Random']]) {
    const o = document.createElement('option');
    o.value = String(v); o.textContent = lab;
    if (v === 1) o.selected = true;
    levelSel.appendChild(o);
  }
  const clearBots = document.createElement('button');
  clearBots.type = 'button';
  clearBots.className = 'bot-clear';
  clearBots.textContent = 'CLEAR BOTS';
  botRow.append(addBot, levelSel, clearBots);
  card.appendChild(botRow);
  addBot.addEventListener('click', () => {
    const lv = parseInt(levelSel.value, 10) | 0;
    sendLobbyCmd(sock, LOBBY_CMD.ADD_BOT, lv);
    // Immediate visual feedback — the LOBBY_ROSTER round-trip is ~1 frame
    // but a brief flash confirms the click landed even on a laggy link, and
    // makes "is the server actually responding?" debuggable at a glance.
    addBot.classList.remove('bot-add-flash');
    void addBot.offsetWidth;
    addBot.classList.add('bot-add-flash');
  });
  clearBots.addEventListener('click', () => {
    sendLobbyCmd(sock, LOBBY_CMD.REMOVE_ALL_BOTS);
  });

  // ---- GOAL (wins target override) ----
  const goalLabel = document.createElement('label');
  goalLabel.textContent = 'Wins to win match';
  card.appendChild(goalLabel);
  const goalSel = document.createElement('select');
  goalSel.className = 'lobby-mode goal-select';
  for (const n of [1, 2, 3, 4, 5]) {
    const o = document.createElement('option');
    o.value = String(n); o.textContent = `${n} win${n === 1 ? '' : 's'}`;
    if (n === 3) o.selected = true;
    goalSel.appendChild(o);
  }
  card.appendChild(goalSel);
  goalSel.addEventListener('change', () => {
    const n = parseInt(goalSel.value, 10) | 0;
    sendLobbyCmd(sock, LOBBY_CMD.SET_WINS_TARGET, n);
  });

  // ---- HOW TO PLAY (collapsible) ----
  const help = document.createElement('details');
  help.className = 'lobby-help';
  help.innerHTML =
    '<summary>❓ HOW TO PLAY</summary>' +
    '<p>Move with joystick. Tap B to place a bomb. Tap K to kick a bomb ' +
    '(or punch a held one in Fun mode). First to win the round target ' +
    '(Best of 3/5) takes the match. Battle Royale shrinks the play area. ' +
    'Fun mode adds wild pickups: ghost, teleport, mega-bomb.</p>';
  card.appendChild(help);

  // ---- SESSION SCORES (collapsible, populated on render) ----
  const scoresDetails = document.createElement('details');
  scoresDetails.className = 'lobby-scores';
  scoresDetails.innerHTML =
    '<summary>\u{1F4CA} SESSION SCORES</summary>' +
    '<ol id="lobby-scoreboard"></ol>';
  card.appendChild(scoresDetails);
  const sb = scoresDetails.querySelector('#lobby-scoreboard');
  const rows = readScores();
  if (rows.length === 0) {
    sb.innerHTML = '<li class="lobby-scores-empty">No matches yet.</li>';
  } else {
    for (const r of rows.slice(0, 10)) {
      const li = document.createElement('li');
      li.innerHTML = `<span class="ls-name">${(r.name || '?').replace(/[<&>]/g, '')}</span>` +
                     `<span class="ls-wins">${r.wins | 0}W</span>`;
      sb.appendChild(li);
    }
  }

  // ---- buttons row ----
  const btnRow = document.createElement('div');
  btnRow.className = 'lobby-btn-row';
  card.appendChild(btnRow);

  // Solo-vs-bots: a single-tap path that fills the room with 3 bots, marks
  // them ready server-side, and gates only on the human pressing READY next.
  const solo = document.createElement('button');
  solo.className = 'lobby-solo';
  solo.textContent = 'PLAY VS BOTS';
  btnRow.appendChild(solo);

  const quick = document.createElement('button');
  quick.className = 'lobby-quick';
  quick.textContent = 'QUICK JOIN';
  btnRow.appendChild(quick);

  const join = document.createElement('button');
  join.className = 'lobby-join';
  join.textContent = 'JOIN';
  btnRow.appendChild(join);

  // Pre-fill from query string first, then fall back to cached identity.
  const pre = readQuery();
  const last = readLastIdentity();
  if (pre.name) name.value = pre.name;
  else if (last && last.name) name.value = last.name;
  chosenColor = pre.color || (last ? last.color : 0);
  swatchEls[chosenColor]?.classList.add('selected');
  mode.value = String(pre.mode || (last ? last.mode : 0));
  if (last && (last.flags & HELLO_FLAG.PRACTICE_VS_AI)) aiCheck.checked = true;

  host.appendChild(wrap);

  // LOBBY_ROSTER (EVENT kind 8) is the source of truth for who's in the room.
  // It carries names, colours, ready bits, and bot flags — none of which are
  // in STATE. The server emits it on every join / leave / ready / bot toggle
  // AND once on WS handshake (so the lobby populates with existing players).
  function applyRoster(payload) {
    if (!payload || payload.length < 2) return;
    if (payload[0] !== EVT.LOBBY_ROSTER) return;
    const roster = parseLobbyRoster(payload);
    if (roster) renderRoster(rosterHost, roster, -1, sock);
  }
  // PHASE_CHANGE: outside LOBBY, the server silently drops LOBBY_CMD frames
  // (ADD_BOT / REMOVE_BOT / SET_WINS_TARGET), which would otherwise look like
  // a broken button. Disable the bot controls and show what's happening.
  function applyPhase(phase) {
    const inLobby = phase === PHASE.LOBBY;
    addBot.disabled = !inLobby;
    clearBots.disabled = !inLobby;
    levelSel.disabled = !inLobby;
    goalSel.disabled = !inLobby;
    addBot.classList.toggle('bot-add-locked', !inLobby);
    if (!inLobby) {
      rosterHost.classList.add('roster-empty');
      rosterHost.textContent = 'Match in progress — JOIN to play the next round';
    }
  }
  function applyEvent(payload) {
    if (!payload || payload.length < 1) return;
    if (payload[0] === EVT.LOBBY_ROSTER) return applyRoster(payload);
    if (payload[0] === EVT.PHASE_CHANGE && payload.length >= 2) return applyPhase(payload[1]);
  }
  // Replay cached frames — the server-sent initial PHASE_CHANGE + LOBBY_ROSTER
  // likely arrived during the welcome splash before this handler existed.
  if (typeof sock.getLast === 'function') {
    applyEvent(sock.getLast(OP.EVENT, EVT.PHASE_CHANGE));
    applyEvent(sock.getLast(OP.EVENT, EVT.LOBBY_ROSTER));
  }
  const unsubEvt = sock.on(OP.EVENT, applyEvent);

  const unsubWelcome = sock.on(OP.WELCOME, (payload) => {
    if (!payload || payload.length < 1) return;
    const pid = payload[0];
    // Hand the chosen identity to the next stage (ready.js). We can't read
    // it back from the server, so we snapshot what we just sent on HELLO.
    const identity = {
      pid,
      name: (name.value || 'player').slice(0, 12),
      color: chosenColor & 7,
    };
    cleanup();
    onJoin(identity);
  });

  function emitHello() {
    const nm = (name.value || 'player').slice(0, 12);
    const enc = new TextEncoder().encode(nm);
    if (enc.length > 12) return;
    const md = parseInt(mode.value, 10) | 0;
    const flags = aiCheck.checked ? HELLO_FLAG.PRACTICE_VS_AI : 0;
    // [u8 nameLen][bytes][u8 color][u8 mode][u8 flags]
    const buf = new Uint8Array(1 + enc.length + 3);
    buf[0] = enc.length;
    buf.set(enc, 1);
    buf[1 + enc.length] = chosenColor & 7;
    buf[1 + enc.length + 1] = md & 3;
    buf[1 + enc.length + 2] = flags & 0xff;
    sock.emit(OP.HELLO, buf);
    // Cache identity so reconnect uses the same slot.
    if (typeof sock.cacheHello === 'function') {
      sock.cacheHello({ name: nm, color: chosenColor, mode: md, flags });
    }
  }

  function attemptJoin(btn) {
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'JOINING...';
    emitHello();
    setTimeout(() => {
      if (btn.disabled) {
        btn.disabled = false;
        btn.textContent = original;
      }
    }, 4000);
  }

  join.addEventListener('click', () => attemptJoin(join));

  solo.addEventListener('click', () => {
    // Force the practice flag on so the server tops up the room with 3 bots.
    aiCheck.checked = true;
    if (!name.value.trim()) {
      const pick = QUICK_NAMES[(Math.random() * QUICK_NAMES.length) | 0];
      name.value = pick + ((Math.random() * 90 + 10) | 0);
    }
    if (chosenColor === 0 && !pre.name && !(last && last.name)) {
      chosenColor = (Math.random() * 8) | 0;
      for (const s of swatchEls) s.classList.remove('selected');
      swatchEls[chosenColor]?.classList.add('selected');
    }
    attemptJoin(solo);
  });

  quick.addEventListener('click', () => {
    if (!name.value.trim()) {
      const pick = QUICK_NAMES[(Math.random() * QUICK_NAMES.length) | 0];
      name.value = pick + ((Math.random() * 90 + 10) | 0);
    }
    if (chosenColor === 0 && !pre.name && !(last && last.name)) {
      chosenColor = (Math.random() * 8) | 0;
      for (const s of swatchEls) s.classList.remove('selected');
      swatchEls[chosenColor]?.classList.add('selected');
    }
    attemptJoin(quick);
  });

  function cleanup() {
    unsubEvt();
    unsubWelcome();
    wrap.remove();
  }

  return { close: cleanup };
}
