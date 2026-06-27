// Kill-streak banners and revenge/rampage callouts.
//
// Listens for OP.EVENT KILL events and maintains a per-killer ledger inside
// the current round. Resets on ROUND_END. Pure-DOM, mounts a banner host
// near the top of the screen and a flash overlay over everything else.
//
// Banner thresholds (per killer, per round):
//   2 kills  -> "DOUBLE!"
//   3 kills  -> "TRIPLE!"  + screen flash
//   4+ kills -> "MASSACRE!" + bigger flash + sfx
// Special callouts (also gated on `killer == localPid` so we only blast the
// local player's screen; other players still see their banner on the host):
//   killing your last-killer -> "REVENGE!"
//   killing 3+ distinct vics -> "RAMPAGE!"

import { OP, EVT } from '../../shared/opcodes.js';
import { Audio } from '../audio.js';

// Canonical one-indexed wire kinds (see server-c/src/game.h). Carrying a
// local zero-indexed copy here used to fire streak banners on every EXPLOSION
// (treated as KILL) and reset the streak state on every PICKUP_TAKEN
// (treated as ROUND_END). Always import.

const BANNER_MS = 1000;

// Mount the streak system. `opts.scope` is 'player' (default — only show
// banners triggered by the local player) or 'host' (show every streak).
export function mountStreaks(sock, scene, opts = {}) {
  const scope = opts.scope || 'player';
  const host = document.getElementById('overlay') || document.body;

  // Banner host: a div near the top that briefly holds one banner at a time.
  const bannerWrap = document.createElement('div');
  bannerWrap.className = 'streak-banner-wrap';
  host.appendChild(bannerWrap);

  // Flash overlay: white-ish full-screen tint that fades out fast.
  const flash = document.createElement('div');
  flash.className = 'streak-flash';
  host.appendChild(flash);

  // Per-round bookkeeping.
  const killsBy = new Map();     // killerId -> count
  const lastKillerOf = new Map();// victimId -> last killerId
  const victimsOf = new Map();   // killerId -> Set<victimId>

  function reset() {
    killsBy.clear();
    lastKillerOf.clear();
    victimsOf.clear();
  }

  function showBanner(text, opts = {}) {
    const b = document.createElement('div');
    b.className = 'streak-banner ' + (opts.cls || '');
    b.textContent = text;
    bannerWrap.appendChild(b);
    // Slight stagger if multiple at once.
    setTimeout(() => b.classList.add('streak-fade'), BANNER_MS);
    setTimeout(() => b.remove(), BANNER_MS + 600);
  }

  function doFlash(strength) {
    flash.style.opacity = String(Math.min(1, strength));
    flash.classList.add('streak-flash-on');
    setTimeout(() => {
      flash.classList.remove('streak-flash-on');
      flash.style.opacity = '0';
    }, 180);
  }

  function localPid() {
    return scene && scene.world ? scene.world.localPid : -1;
  }

  function isRelevant(killer) {
    if (scope === 'host') return true;
    return killer === localPid();
  }

  function handleKill(killer, victim) {
    // Suicide / unowned kills don't count toward streaks.
    if (killer === 0xff || killer === victim) {
      lastKillerOf.set(victim, killer);
      return;
    }
    const prev = killsBy.get(killer) || 0;
    const n = prev + 1;
    killsBy.set(killer, n);

    let vs = victimsOf.get(killer);
    if (!vs) { vs = new Set(); victimsOf.set(killer, vs); }
    vs.add(victim);

    // Revenge: killing the player who last killed me.
    const myLastKiller = lastKillerOf.get(killer);
    if (myLastKiller !== undefined && myLastKiller === victim && isRelevant(killer)) {
      showBanner('REVENGE!', { cls: 'streak-revenge' });
    }

    // Streak banners.
    if (isRelevant(killer)) {
      if (n === 2) showBanner('DOUBLE!');
      else if (n === 3) { showBanner('TRIPLE!', { cls: 'streak-triple' }); doFlash(0.35); }
      else if (n >= 4) {
        showBanner('MASSACRE!', { cls: 'streak-massacre' });
        doFlash(0.6);
        Audio.play('explosion');
      }
      if (vs.size === 3) showBanner('RAMPAGE!', { cls: 'streak-rampage' });
    }

    lastKillerOf.set(victim, killer);
  }

  const offEvt = sock.on(OP.EVENT, (payload) => {
    if (!payload || payload.length < 1) return;
    const kind = payload[0];
    const p = payload.subarray(1);
    if (kind === EVT.KILL && p.length >= 2) {
      handleKill(p[0], p[1]);
    } else if (kind === EVT.ROUND_END) {
      reset();
    }
  });

  return {
    destroy() {
      offEvt();
      bannerWrap.remove();
      flash.remove();
    },
    _debug: { killsBy, lastKillerOf, victimsOf },
  };
}
