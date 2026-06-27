// Top-bar HUD: round counter, player strip, kill feed, emote palette.
//
// HUD is rendered as DOM overlay (cheap, accessible, easy to style) rather
// than Pixi text — there's no perf reason for Pixi here and DOM text crisps
// up on high-DPI displays for free.
//
// The HUD is driven by two streams:
//   - GameState (read every frame for player lives + round)
//   - EVENT (KILL feeds the right-side ticker, CHAT pops emote bubbles)

import { OP, EVT, PHASE } from '../../shared/opcodes.js';
import { Audio } from '../audio.js';

const EMOTES = ['\u{1F604}', '\u{1F620}', '\u{1F4A3}', '\u{1F44B}'];
// EVT.* are canonical one-indexed wire kinds. A local zero-indexed copy used
// to fire kill-feed entries on every EXPLOSION and bump the round counter on
// every PICKUP_TAKEN — always import.
const KILL_FEED_MAX = 5;
const KILL_FEED_FADE_MS = 5000;
const BUBBLE_MS = 2000;

// hueFor(colorId): map 0..7 onto a stable HSL ring.
function hueFor(c) { return (c * 45) % 360; }

export function mountHUD(app, sock, scene) {
  const hud = document.getElementById('hud');
  if (!hud) return null;

  // ---------- structure ----------
  hud.innerHTML = '';

  const top = document.createElement('div');
  top.className = 'hud-top';
  hud.appendChild(top);

  const players = document.createElement('div');
  players.className = 'hud-players';
  top.appendChild(players);

  const round = document.createElement('div');
  round.className = 'hud-round';
  round.textContent = 'Round 1';
  top.appendChild(round);

  const feed = document.createElement('div');
  feed.className = 'hud-feed';
  top.appendChild(feed);

  // Emote palette: 4 buttons, bottom-right above the bomb button.
  const palette = document.createElement('div');
  palette.className = 'hud-emotes';
  for (let i = 0; i < EMOTES.length; i++) {
    const b = document.createElement('button');
    b.className = 'hud-emote';
    b.textContent = EMOTES[i];
    b.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      sock.emit(OP.CHAT, i & 0xff);
      // Optimistic local bubble over our own avatar.
      const localPid = scene && scene.world ? scene.world.localPid : -1;
      if (localPid >= 0) showBubble(localPid, i);
    });
    palette.appendChild(b);
  }
  hud.appendChild(palette);

  // Audio toggles — sit in the top-right corner of the HUD. Defaults are
  // OFF (set in audio.js), so a fresh visitor sees both buttons in their
  // off state and has to opt in. State persists across reloads via
  // localStorage (the Audio module handles the storage).
  const audioBar = document.createElement('div');
  audioBar.className = 'hud-audio-bar';
  function makeAudioToggle(label, isOn, onChange, glyphOn, glyphOff) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hud-audio-btn';
    b.setAttribute('aria-label', label + (isOn() ? ' (on)' : ' (off)'));
    function paint() {
      const on = isOn();
      b.classList.toggle('hud-audio-on', on);
      b.classList.toggle('hud-audio-off', !on);
      b.textContent = on ? glyphOn : glyphOff;
      b.title = `${label}: ${on ? 'ON' : 'OFF'} — click to ${on ? 'mute' : 'unmute'}`;
    }
    b.addEventListener('click', (ev) => {
      ev.preventDefault();
      onChange(!isOn());
      paint();
    });
    paint();
    return b;
  }
  audioBar.appendChild(makeAudioToggle(
    'Sound effects',
    () => Audio.isSfxEnabled(),
    (v) => Audio.setSfxEnabled(v),
    '\u{1F50A}', '\u{1F507}',   /* 🔊 / 🔇 */
  ));
  audioBar.appendChild(makeAudioToggle(
    'Music',
    () => Audio.isMusicEnabled(),
    (v) => Audio.setMusicEnabled(v),
    '\u{1F3B5}', '\u{1F507}',   /* 🎵 / 🔇 */
  ));
  hud.appendChild(audioBar);

  // ---------- player strip ----------
  // Reuses one <div> per player id. Built lazily — order follows GameState.
  const playerEls = new Map(); // id -> { el, name, lives, bubble }

  function ensurePlayerRow(p) {
    let row = playerEls.get(p.id);
    if (row) return row;
    const el = document.createElement('div');
    el.className = 'hud-player';
    const dot = document.createElement('span');
    dot.className = 'hud-dot';
    dot.style.background = `hsl(${hueFor(p.id & 7)} 70% 55%)`;
    const name = document.createElement('span');
    name.className = 'hud-name';
    name.textContent = `P${p.id + 1}`;
    const lives = document.createElement('span');
    lives.className = 'hud-lives';
    lives.textContent = '♥'.repeat(Math.max(0, p.hp | 0));
    const bubble = document.createElement('div');
    bubble.className = 'hud-bubble';
    bubble.style.display = 'none';
    el.append(dot, name, lives, bubble);
    players.appendChild(el);
    row = { el, name, lives, bubble };
    playerEls.set(p.id, row);
    return row;
  }

  function syncPlayers(gs) {
    const seen = new Set();
    for (const p of gs.players) {
      seen.add(p.id);
      const row = ensurePlayerRow(p);
      const livesStr = '♥'.repeat(Math.max(0, p.hp | 0));
      if (row.lives.textContent !== livesStr) row.lives.textContent = livesStr;
      row.el.classList.toggle('hud-player-dead', (p.hp | 0) <= 0);
    }
    for (const [id, row] of playerEls) {
      if (!seen.has(id)) {
        row.el.remove();
        playerEls.delete(id);
      }
    }
  }

  function showBubble(pid, emoteIdx) {
    const row = playerEls.get(pid);
    if (!row) return;
    row.bubble.textContent = EMOTES[emoteIdx] || '?';
    row.bubble.style.display = '';
    if (row._bubbleTimer) clearTimeout(row._bubbleTimer);
    row._bubbleTimer = setTimeout(() => {
      row.bubble.style.display = 'none';
    }, BUBBLE_MS);
  }

  // ---------- kill feed ----------
  function pushFeed(text) {
    const line = document.createElement('div');
    line.className = 'hud-feed-line';
    line.textContent = text;
    feed.appendChild(line);
    while (feed.children.length > KILL_FEED_MAX) feed.removeChild(feed.firstChild);
    setTimeout(() => {
      line.classList.add('hud-feed-fade');
      setTimeout(() => line.remove(), 500);
    }, KILL_FEED_FADE_MS);
  }

  // ---------- wire ----------
  // Round counter: we don't have a round packet yet, so we synthesise the
  // text from PHASE_CHANGE transitions. wasRoundEnd guards the bump so a
  // PLAYING transition coming from LOBBY (new match) is treated as round 1,
  // not round 2.
  let roundNum = 1;
  let wasRoundEnd = false;
  sock.on(OP.EVENT, (payload) => {
    if (!payload || payload.length < 1) return;
    const kind = payload[0];
    const p = payload.subarray(1);
    if (kind === EVT.KILL && p.length >= 2) {
      // 0xFF in p[0] is the engine's sentinel for "no owner" — environmental
      // deaths (flame, sudden-death wall). Rendering `P${0xff + 1}` produced
      // bogus "P256 -> P2" lines. Show the blast glyph instead so the feed
      // reads as "<environment> killed P2". p[1] (victim) is always a real pid.
      const killer = p[0] === 0xff ? '💥' : `P${p[0] + 1}`;
      pushFeed(`${killer} → P${p[1] + 1}`);
    } else if (kind === EVT.PHASE_CHANGE && p.length >= 1) {
      // Bump only when a NEW round actually begins (PHASE_CHANGE → PLAYING).
      // Bumping on ROUND_END would tick to "Round N+1" after the last round
      // of a match (the server transitions to MATCH_END instead, so there's
      // no round N+1) and falsely advertise an upcoming round that never starts.
      // Reset to 1 when the server bounces back to LOBBY between matches.
      const phase = p[0];
      if (phase === PHASE.MATCH /* PLAYING */ && wasRoundEnd) {
        roundNum += 1;
        round.textContent = `Round ${roundNum}`;
      } else if (phase === PHASE.LOBBY) {
        roundNum = 1;
        round.textContent = `Round ${roundNum}`;
      }
      wasRoundEnd = (phase === PHASE.ROUND_END);
    }
  });

  // CHAT from other players -> bubble.
  sock.on(OP.CHAT, (payload) => {
    if (!payload || payload.length < 2) return;
    showBubble(payload[0], payload[1]);
  });

  // Tick: sync the player strip from the live state if scene is available.
  if (scene && scene.state) {
    app.ticker.add(() => syncPlayers(scene.state));
  }

  return { showBubble, pushFeed };
}
