// End-of-round MVP overlay.
//
// On every OP.EVENT ROUND_END we tally per-round kills, pickups and "last
// standing" status, pop a 4-second animated card naming the round winner
// and the round MVP, then auto-dismiss.
//
// Stats are derived from the EVENT stream (KILL, PICKUP_TAKEN) and the
// current GameState (for HP at round end). We deliberately don't ask the
// server for a stats packet — the engagement layer should stay clientside.

import { OP, EVT } from '../../shared/opcodes.js';
import { Audio } from '../audio.js';

// EVT.* are the canonical one-indexed wire kinds (see server-c/src/game.h).
// This file previously carried its own zero-indexed copies (KILL=2, PICKUP=3,
// ROUND_END=4) which silently shifted every dispatch by one — every pickup
// fired the ROUND_END branch, popping the MVP overlay card. Always import.
const SHOW_MS = 4000;

const COLORS = [
  '#e74c3c', '#3498db', '#2ecc71', '#f1c40f',
  '#9b59b6', '#1abc9c', '#e67e22', '#ecf0f1',
];

// nameLookup(pid) -> displayed string; defaults to "P{id}" if not provided.
export function mountMVP(sock, scene, opts = {}) {
  const host = document.getElementById('overlay') || document.body;
  const nameLookup = opts.nameLookup || ((id) => `P${(id | 0) + 1}`);

  let kills = new Map();    // killerId -> count
  let assists = new Map();  // (unused unless server adds; reserved for future)
  let pickups = new Map();  // playerId -> count
  let lastWasComeback = new Map(); // playerId -> { hp: 1 at round-end? }

  function reset() {
    kills = new Map();
    assists = new Map();
    pickups = new Map();
    lastWasComeback = new Map();
  }

  function bump(map, key) { map.set(key, (map.get(key) || 0) + 1); }

  function pickMvp() {
    // Score: kills*3 + pickups + (assists)
    let bestId = -1, bestScore = -1;
    const ids = new Set([...kills.keys(), ...pickups.keys(), ...assists.keys()]);
    for (const id of ids) {
      const s = (kills.get(id) || 0) * 3
              + (pickups.get(id) || 0)
              + (assists.get(id) || 0);
      if (s > bestScore) { bestScore = s; bestId = id; }
    }
    return { id: bestId, score: bestScore };
  }

  function showCard(winnerId) {
    const wrap = document.createElement('div');
    wrap.className = 'mvp-wrap';

    const card = document.createElement('div');
    card.className = 'mvp-card';
    wrap.appendChild(card);

    // Winner row.
    const win = document.createElement('div');
    win.className = 'mvp-winner';
    const winColor = COLORS[winnerId & 7] || '#fff';
    win.innerHTML =
      `<div class="mvp-winner-dot" style="background:${winColor}"></div>` +
      `<div class="mvp-winner-label">ROUND WINNER</div>` +
      `<div class="mvp-winner-name">${escapeHtml(nameLookup(winnerId))}</div>`;
    card.appendChild(win);

    // MVP row.
    const mvp = pickMvp();
    if (mvp.id >= 0) {
      const m = document.createElement('div');
      m.className = 'mvp-mvp';
      const mc = COLORS[mvp.id & 7] || '#fff';
      m.innerHTML =
        `<div class="mvp-mvp-label">MVP</div>` +
        `<div class="mvp-mvp-dot" style="background:${mc}"></div>` +
        `<div class="mvp-mvp-name">${escapeHtml(nameLookup(mvp.id))}</div>` +
        `<div class="mvp-mvp-score">${mvp.score} pts</div>`;
      card.appendChild(m);
    }

    // Stats table.
    const table = document.createElement('div');
    table.className = 'mvp-table';
    const idsSeen = new Set([...kills.keys(), ...pickups.keys()]);
    if (scene && scene.state) {
      for (const p of scene.state.players) idsSeen.add(p.id);
    }
    const header = document.createElement('div');
    header.className = 'mvp-row mvp-row-head';
    // Full words in the info panel — single-letter column headers ("K", "P",
    // "HP") read as cryptic without a legend. Stat values themselves are
    // small integers that fit fine under longer labels.
    header.innerHTML = `<span>PLAYER</span><span>KILLS</span><span>PICKUPS</span><span>LIVES</span>`;
    table.appendChild(header);
    for (const id of [...idsSeen].sort((a, b) =>
      (kills.get(b) || 0) - (kills.get(a) || 0))) {
      const hp = scene && scene.state
        ? (scene.state.players.find(p => p.id === id)?.hp ?? 0)
        : 0;
      const row = document.createElement('div');
      row.className = 'mvp-row';
      const c = COLORS[id & 7] || '#fff';
      row.innerHTML =
        `<span><span class="mvp-dot" style="background:${c}"></span>` +
          `${escapeHtml(nameLookup(id))}</span>` +
        `<span>${kills.get(id) || 0}</span>` +
        `<span>${pickups.get(id) || 0}</span>` +
        `<span>${hp}</span>`;
      table.appendChild(row);
    }
    card.appendChild(table);

    // Badges.
    const badges = document.createElement('div');
    badges.className = 'mvp-badges';
    // Last Standing: winner is the only one with hp>0.
    if (scene && scene.state) {
      const alive = scene.state.players.filter(p => p.hp > 0);
      if (alive.length === 1 && alive[0].id === winnerId) {
        badges.appendChild(badge('LAST STANDING'));
      }
      const winnerHp = scene.state.players.find(p => p.id === winnerId)?.hp;
      if (winnerHp === 1) badges.appendChild(badge('COMEBACK KING'));
    }
    card.appendChild(badges);

    host.appendChild(wrap);
    // Tiny stagger so the CSS transition triggers.
    requestAnimationFrame(() => wrap.classList.add('mvp-in'));
    Audio.play('pickup'); // placeholder victory stinger

    setTimeout(() => wrap.classList.add('mvp-out'), SHOW_MS - 400);
    setTimeout(() => wrap.remove(), SHOW_MS);
  }

  function badge(text) {
    const el = document.createElement('div');
    el.className = 'mvp-badge';
    el.textContent = text;
    return el;
  }

  // Defer the stats overlay until the celebration confetti (fired by
  // scene.js on ROUND_END after a 650 ms burn hold, particle life up to
  // ~2200 ms) has mostly played out — otherwise the card masks the
  // confetti and the user never sees the celebration on match-decider
  // rounds. The card schedules its dismissal off its own appearance, so a
  // late mount doesn't bleed into the next round. Snapshot kills/pickups
  // synchronously here so the deferred showCard reads the same numbers it
  // would have if it ran immediately.
  const CARD_DELAY_MS = 2500;
  const offEvt = sock.on(OP.EVENT, (payload) => {
    if (!payload || payload.length < 1) return;
    const kind = payload[0];
    const p = payload.subarray(1);
    if (kind === EVT.KILL && p.length >= 2) {
      const killer = p[0], victim = p[1];
      if (killer !== victim && killer !== 0xff) bump(kills, killer);
    } else if (kind === EVT.PICKUP_TAKEN && p.length >= 1) {
      bump(pickups, p[0]);
    } else if (kind === EVT.ROUND_END && p.length >= 1) {
      const winnerId = p[0];
      const killsSnap = new Map(kills);
      const pickupsSnap = new Map(pickups);
      reset();
      setTimeout(() => {
        const savedKills = kills;
        const savedPickups = pickups;
        kills = killsSnap;
        pickups = pickupsSnap;
        try { showCard(winnerId); } finally {
          kills = savedKills;
          pickups = savedPickups;
        }
      }, CARD_DELAY_MS);
    }
  });

  return { destroy() { offEvt(); } };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
