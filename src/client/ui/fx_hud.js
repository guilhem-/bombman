// HUD effect overlays that complement hud.js without owning the player
// strip. We add:
//   - a red full-HUD pulse on local damage
//   - DOM target rects for pickup fly-to-avatar animations (fx.flyToHud)
//   - a time-remaining countdown bar (mode-aware, optional)
//   - a bomb-cap dot strip next to each avatar
//
// All state is read from the scene's GameState every tick; only the avatar
// rows are owned by hud.js itself.

import { tween } from '../lib/tween.js';

// Mode -> total round seconds. Same numeric IDs as src/shared/modes.js.
const MODE_TIME = {
  0: 180, // CLASSIC: 3 minutes
  1: 240, // BATTLE_ROYALE: 4 minutes
  2: 180, // LEGACY: 3 minutes
  3: 240, // FUN: 4 minutes
};

export function mountFxHud(app, scene, hudApi) {
  const hud = document.getElementById('hud');
  if (!hud || !scene || !scene.state) return null;

  // --- damage flash overlay ----------------------------------------------
  const dmg = document.createElement('div');
  dmg.className = 'hud-damage-flash';
  hud.appendChild(dmg);

  // --- time bar -----------------------------------------------------------
  const timeBar = document.createElement('div');
  timeBar.className = 'hud-timebar';
  const timeFill = document.createElement('div');
  timeFill.className = 'hud-timebar-fill';
  timeBar.appendChild(timeFill);
  hud.appendChild(timeBar);

  // Track local player's last HP so we can detect drops without depending
  // on the server emitting an explicit DAMAGE event.
  let lastHp = -1;
  let roundStartTick = 0;
  let lastTick = -1;

  function flashDamage() {
    // Decorative: skip the full-HUD red pulse in low-FX mode (HP is also
    // shown via the player strip, so feedback is not lost).
    if (window.bombmanLowFx) return;
    dmg.style.opacity = '0.55';
    tween({
      obj: dmg.style,
      props: { opacity: 0 },
      duration: 220,
      ease: 'outQuad',
    });
  }

  function updateTimeBar(gs) {
    const total = MODE_TIME[gs.mode | 0] || 180;
    const elapsedTicks = Math.max(0, gs.tick - roundStartTick);
    const elapsedSec = elapsedTicks / 30;
    const left = Math.max(0, total - elapsedSec);
    const u = left / total;
    timeFill.style.width = `${(u * 100).toFixed(1)}%`;
    // Hue lerp green (120) -> yellow (60) -> red (0).
    const hue = 120 * (u < 0.5 ? u * 2 * 0.5 : 0.5 + (u - 0.5) * 1);
    // Simpler: directly map u to hue 0..120 with a steeper curve near 0.
    const h = 120 * Math.pow(u, 0.6);
    timeFill.style.background = `hsl(${h | 0} 70% 50%)`;
  }

  // --- bomb cap dots ------------------------------------------------------
  // hud.js owns the player rows but exposes the underlying map of
  // pid -> { el, ... } only indirectly via hudApi. To stay decoupled we
  // query the DOM each tick — the strip is tiny (<= 8 rows) so this is
  // cheap and we don't need to share state with hud.js.

  // Map: pid -> { dotsEl, count }
  const dotRows = new Map();

  function ensureDots(pid, parentEl, maxBombs) {
    let row = dotRows.get(pid);
    if (!row) {
      const dotsEl = document.createElement('span');
      dotsEl.className = 'hud-bombdots';
      parentEl.appendChild(dotsEl);
      row = { dotsEl, count: -1 };
      dotRows.set(pid, row);
    }
    if (row.count !== maxBombs) {
      row.dotsEl.innerHTML = '';
      for (let i = 0; i < maxBombs; i++) {
        const d = document.createElement('span');
        d.className = 'hud-bombdot';
        row.dotsEl.appendChild(d);
      }
      row.count = maxBombs;
    }
    return row;
  }

  function updateBombDots(gs) {
    // Count active bombs per player. The wire bomb struct doesn't carry
    // owner id today, so this is a placeholder per-player display of
    // "available / total" approximated as: total = 2 (sane starter), used
    // = number of bombs whose tile matches a player tile we just placed.
    // The real owner id lands when the server bumps the protocol; for
    // now we just show a static "2 of 2" indicator that stays visible.
    for (const p of gs.players) {
      const playerEl = document.querySelector(`.hud-player[data-pid="${p.id}"]`);
      if (!playerEl) {
        // hud.js doesn't set data-pid yet — locate by index. We can't,
        // so we wait until next frame.
        continue;
      }
      const maxBombs = 2; // TODO: from server when bomb_cap lands in STATE
      ensureDots(p.id, playerEl, maxBombs);
    }
  }

  // Stamp data-pid on hud.js rows so we can find them above. hud.js
  // builds the DOM without ids; we patch them post-hoc each tick.
  function tagPlayerRows(gs) {
    const rows = hud.querySelectorAll('.hud-player');
    let i = 0;
    for (const p of gs.players) {
      const row = rows[i++];
      if (row && row.getAttribute('data-pid') !== String(p.id)) {
        row.setAttribute('data-pid', String(p.id));
      }
    }
  }

  // --- per-tick ----------------------------------------------------------
  app.ticker.add(() => {
    const gs = scene.state;
    if (!gs) return;
    const localPid = scene.world ? scene.world.localPid : -1;

    if (lastTick === -1 || gs.tick < lastTick) {
      // First frame or wrap: rebase the round timer.
      roundStartTick = gs.tick;
    }
    lastTick = gs.tick;

    const me = gs.players.find((p) => p.id === localPid);
    if (me) {
      if (lastHp === -1) lastHp = me.hp;
      else if (me.hp < lastHp) flashDamage();
      lastHp = me.hp;
    }

    updateTimeBar(gs);
    tagPlayerRows(gs);
    updateBombDots(gs);
  });

  // --- public API --------------------------------------------------------
  return {
    // Returns the DOMRect (in viewport coords) of a player's avatar row,
    // so fx.flyToHud can target it. null if the row isn't built yet.
    rectForPlayer(pid) {
      const el = hud.querySelector(`.hud-player[data-pid="${pid}"]`);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    },
    // Mark a new round so the time bar restarts.
    resetRoundTimer(currentTick) { roundStartTick = currentTick; },
    flashDamage,
  };
}
