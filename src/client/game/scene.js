// Scene boot: glues atlas + world + camera + fx + sock + Pixi ticker.
//
// Responsibilities:
//   - load the sprite atlas (await)
//   - own a GameState the World renders from
//   - subscribe to OP.WELCOME / OP.STATE / OP.EVENT and dispatch them
//   - run the Pixi ticker for sprite animation, fx particles, camera shake
//   - cue audio (spatial SFX, music crossfade on round transitions)
//
// We deliberately do NOT spawn the network here; main.js does that and hands
// us the connected Sock.

import { Container } from 'pixi.js';
import { loadAtlas } from './atlas.js';
import { World } from './world.js';
import { Camera } from './camera.js';
import { FX, PICKUP_COLORS } from './fx.js';
import { OP, EVT, PHASE } from '../../shared/opcodes.js';
import { newGameState, decodeState, TILE } from '../../shared/state.js';
import { Audio } from '../audio.js';
import { attachTransitions, irisWipe, flash } from '../ui/transitions.js';
import { parseLobbyRoster } from '../ui/roster.js';
import { ambianceForRound } from './ambiance.js';

// NB: until this import was added the file carried its OWN local EVT enum
// using zero-based indices (BOMB_PLACED:0, EXPLOSION:1, KILL:2, ...). The wire
// protocol is one-based (1..9, see server-c/src/game.h). The mismatch silently
// shifted every dispatch by one — every BOMB_PLACED was treated as EXPLOSION,
// every EXPLOSION as KILL, BRICK_BROKEN and PHASE_CHANGE matched nothing at
// all. Using the canonical EVT here is load-bearing; do not re-introduce a
// local copy of these numbers.

// Heuristic dust emit cadence: a moving local player drops a puff at most
// every DUST_INTERVAL_MS regardless of how often STATE arrives.
const DUST_INTERVAL_MS = 220;

export async function boot(app, sock) {
  const root = new Container();
  root.label = 'scene-root';
  app.stage.addChild(root);

  // Transitions live above the scene root but below the HUD — done here
  // because attachTransitions creates a pixi-side layer.
  attachTransitions(app);

  // Load art. If it fails (offline, missing assets), surface the error in the
  // console and bail out gracefully — main.js will keep the lobby up.
  let atlas;
  try {
    atlas = await loadAtlas();
  } catch (e) {
    console.error('atlas load failed', e);
    return { root, world: null, state: null };
  }

  // Game state lives in the scene; both the renderer and the HUD read it.
  // seed=0 mode=0 are placeholders until WELCOME arrives.
  const state = newGameState(0, 0);
  const world = new World(atlas, state);

  // Wrap the World in a Camera container so we can shake without fighting
  // World.followLocalPlayer (which only writes to world.x/y).
  const camera = new Camera(world);
  root.addChild(camera);

  // FX layer — placed on the world.fxLayer so it inherits the world scale
  // and sits above tiles/entities. We could attach it as a sibling on
  // root, but then particles would always render at screen scale and the
  // sub-tile dust puffs would feel huge. Keeping it on the world matches
  // explosion sprite sizing.
  const fx = new FX(world.fxLayer);

  function resize() {
    const sw = app.renderer.width / app.renderer.resolution;
    const sh = app.renderer.height / app.renderer.resolution;
    world.fit(sw, sh);
    // Camera's "rest" position so shake centers around fit().
    camera.setBase(0, 0);
  }
  resize();
  window.addEventListener('resize', resize);

  // WELCOME: [u8 playerId][u8 tickHz][u8 mapW][u8 mapH][u16 seed]
  sock.on(OP.WELCOME, (payload) => {
    if (!payload || payload.length < 6) return;
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const pid = dv.getUint8(0);
    const tickHz = dv.getUint8(1);
    const mapW = dv.getUint8(2);
    const mapH = dv.getUint8(3);
    const seed = dv.getUint16(4, true);
    state.seed = seed;
    state.mode = 0;
    world.localPid = pid;
    console.log('[scene] welcome', { pid, tickHz, mapW, mapH, seed });

    // Round-start iris-in + lobby->classic music crossfade. Fire-and-forget
    // — if music files are absent the crossfade is silent and harmless.
    Audio.playMusicCrossfade('classic', 700);
    irisWipe(700, 'in').catch(() => {});
  });

  // STATE: decoder consumes the full frame including the leading opcode.
  // Sock has already stripped the opcode, so re-prepend it for decodeState().
  function applyStatePayload(payload) {
    const buf = new Uint8Array(payload.length + 1);
    buf[0] = OP.STATE;
    buf.set(payload, 1);
    try {
      decodeState(buf, state);
    } catch (e) {
      console.warn('decodeState failed', e);
      return;
    }
    state.phase = 'playing';
  }
  sock.on(OP.STATE, applyStatePayload);
  // Atlas load is async; if a STATE keyframe arrived during the load we'd
  // otherwise have to wait up to ~1 s for the next keyframe before tiles
  // appear. Replay the cached one so the first frame already has the map.
  if (typeof sock.getLast === 'function') {
    const cachedState = sock.getLast(OP.STATE);
    if (cachedState) applyStatePayload(cachedState);
  }

  // External event listeners (hud, etc).
  const listeners = new Set();
  let hudApi = null; // set by setHudApi() so fx can target avatar rects

  // Track local player's previous position to throw dust on actual motion
  // rather than every state apply.
  let lastLocalX = -1;
  let lastLocalY = -1;
  let lastDustEmit = 0;

  // Current server-reported phase (PHASE.* — 0..4). Used so the round-result
  // card's delayed render can bail when the game has already moved on, and so
  // any non-ROUND_END transition guarantees the card is dismissed.
  let gamePhase = PHASE.MATCH; /* scene mounts on PHASE_CHANGE → MATCH */

  // Per-round ambiance selection. The server's `seed` is in WELCOME; the
  // round number isn't on the wire so we count COUNTDOWN → MATCH transitions
  // (which correspond 1:1 with round starts). Re-applies on every COUNTDOWN
  // so the new round's palette is in place by the time tiles render.
  let roundIdx = 0;
  function applyAmbianceForRound() {
    // ambianceForRound consults the persisted theme pref (set in the
    // pre-lobby) and either pins a single theme for the whole match or
    // cycles via the (seed, round) derivation when set to 'random'.
    const amb = ambianceForRound(state.seed | 0, roundIdx);
    world.setAmbiance(amb);
  }
  applyAmbianceForRound();

  // pid -> { name, color } from LOBBY_ROSTER. Updated whenever a roster
  // arrives (cached one is replayed at boot via sock.getLast). Used to colour
  // sprites correctly and to label players with their chosen name instead of
  // a generic "P<n>".
  const pidInfo = new Map();
  function ingestRoster(payload) {
    if (!payload || payload[0] !== EVT.LOBBY_ROSTER) return;
    const rows = parseLobbyRoster(payload);
    if (!rows) return;
    for (const r of rows) {
      pidInfo.set(r.pid, { name: r.name, color: r.color });
      world.pidColor.set(r.pid, r.color & 7);
    }
  }
  if (typeof sock.getLast === 'function') {
    ingestRoster(sock.getLast(OP.EVENT, EVT.LOBBY_ROSTER));
  }
  function nameForPid(pid) {
    const info = pidInfo.get(pid);
    if (info && info.name) return info.name;
    return `P${(pid | 0) + 1}`;  // 1-indexed: user-facing labels start at P1
  }

  // EVENT: dispatch by kind. STATE remains the source of truth — these
  // are SFX/feedback only.
  sock.on(OP.EVENT, (payload) => {
    if (!payload || payload.length < 1) return;
    const kind = payload[0];
    const p = payload.subarray(1);
    handleEvent(kind, p);
    for (const fn of listeners) {
      try { fn(kind, p); } catch (e) { console.error('event listener', e); }
    }
  });

  function listenerPos() {
    const me = state.players.find((pl) => pl.id === world.localPid);
    return me ? { x: me.x, y: me.y } : { x: 7, y: 6 };
  }

  function handleEvent(kind, p) {
    const now = performance.now();
    const L = listenerPos();
    switch (kind) {
      case EVT.BOMB_PLACED: {
        // [ownerId, tx, ty, power] per protocol.md
        const tx = p.length >= 3 ? p[1] : L.x;
        const ty = p.length >= 3 ? p[2] : L.y;
        Audio.play3D('bomb_place', tx, ty, L.x, L.y);
        break;
      }
      case EVT.EXPLOSION: {
        if (p.length < 3) break;
        const tx = p[0], ty = p[1], power = p[2];
        // Arm reaches (tiles past centre in each direction) supplied by the
        // server. Older payloads (5-byte legacy: just tx/ty/power) fall back
        // to `power` in every direction — flame may over-shoot bricks then,
        // which is the bug we're fixing on the server side too.
        const reaches = p.length >= 7
          ? [p[3], p[4], p[5], p[6]]
          : [power, power, power, power];
        world.addExplosion(tx, ty, reaches, now);
        if (!window.bombmanLowFx) {
          fx.explosionBurst(tx, ty, power);
          camera.shake(power * 1.5, 200);
        }
        Audio.duck(0.5, 220);
        Audio.play3D('explosion', tx, ty, L.x, L.y);
        break;
      }
      case EVT.BRICK_BROKEN: {
        if (p.length < 2) break;
        const tx = p[0], ty = p[1];
        if (!window.bombmanLowFx) fx.brickBreak(tx, ty);
        /* No dedicated SFX — the EXPLOSION sound already covers the audio
         * cue, and a brick-shatter clip would just muddy the chain blasts. */
        break;
      }
      case EVT.KILL: {
        // [byId, victimId]. byId === 0xFF = environmental death (flame /
        // shrink ring). Use the dedicated burn fx for flame deaths so it
        // reads visually different from a sudden-death wall kill.
        const byId = p.length >= 1 ? p[0] : -1;
        const victimId = p.length >= 2 ? p[1] : -1;
        const victim = state.players.find((pl) => pl.id === victimId);
        const color = victim ? (0xff0000 | ((victim.id * 30) & 0xff) << 8) : 0xff3344;
        if (victim && !window.bombmanLowFx) {
          if (byId === 0xff) fx.playerBurn(victim.x, victim.y, color);
          else               fx.kill(victim.x, victim.y, color);
        }
        if (!window.bombmanLowFx) camera.shake(2, 100);
        Audio.play('kill');
        if (victimId === world.localPid) {
          // Local death sting — quick red full-screen flash. Gameplay-critical
          // feedback, kept even in low-FX mode.
          flash(0xff2222, 260);
        }
        break;
      }
      case EVT.PICKUP_TAKEN: {
        // [playerId, tx, ty, kind]. playerId === 0xFF = pickup burned by
        // a blast (distinct char/smoke visuals so it reads as "destroyed,
        // nobody got it"). A real pickup is feedback-by-sound-only at the
        // user's request — the pulsing aura overlay was perceived as noisy,
        // and the HUD/stat track already credits the pickup elsewhere.
        if (p.length < 4) break;
        const pid = p[0], tx = p[1], ty = p[2], kind = p[3];
        if (pid === 0xff) {
          if (!window.bombmanLowFx) fx.pickupBurn(tx, ty, kind);
          Audio.play3D('explosion', tx, ty, L.x, L.y);
        } else {
          Audio.play3D('pickup', tx, ty, L.x, L.y);
        }
        break;
      }
      case EVT.ROUND_END: {
        // [winnerId]
        const winnerId = p.length >= 1 ? p[0] : -1;
        Audio.duck(0.8, 600);
        Audio.playMusicCrossfade('victory', 600);
        // Two-phase celebration. Confetti is now fired EARLY (right after the
        // player-burn animation lands, ~650 ms) so it gets the screen to
        // itself. The info card + iris wipe wait until the confetti window
        // mostly closes — fx.confetti's particles live up to ~2200 ms, so a
        // 2500 ms delay before the card lets the user actually see the
        // celebration instead of having it masked by the dark iris cover.
        // Both timers re-check gamePhase so a tab-throttled timeout firing
        // after the server has already advanced doesn't create a card with
        // no hide trigger.
        const BURN_HOLD_MS = 650;
        const CARD_DELAY_MS = 2500;
        setTimeout(() => {
          if (gamePhase !== PHASE.ROUND_END && gamePhase !== PHASE.MATCH_END) return;
          if (!window.bombmanLowFx) {
            camera.shake(6, 600);
            const cx = (15 * TILE) / 2;
            const cy = (13 * TILE) / 2;
            fx.confetti(cx, cy);
          }
        }, BURN_HOLD_MS);
        setTimeout(() => {
          if (gamePhase !== PHASE.ROUND_END && gamePhase !== PHASE.MATCH_END) return;
          showRoundResult(winnerId);
          irisWipe(800, 'out').then(() => {
            if (hudApi && hudApi.resetRoundTimer) hudApi.resetRoundTimer(state.tick);
            irisWipe(700, 'in').catch(() => {});
            Audio.playMusicCrossfade('classic', 900);
          }).catch(() => {});
        }, CARD_DELAY_MS);
        console.log('[scene] round end', winnerId);
        break;
      }
      case EVT.MODE_CHANGE:
        // HUD listens via onEvent() below.
        break;
      case EVT.LOBBY_ROSTER: {
        // Re-prepend the kind byte: ingestRoster expects the payload as the
        // socket layer delivers it (kind at [0]). p here is payload.subarray(1).
        const replay = new Uint8Array(p.length + 1);
        replay[0] = EVT.LOBBY_ROSTER;
        replay.set(p, 1);
        ingestRoster(replay);
        break;
      }
      case EVT.PHASE_CHANGE: {
        // Wipe leftover flame sprites on every transition — belt-and-braces
        // so the new round's first frame is clean. Result panel hides on any
        // exit from ROUND_END / MATCH_END so it can't outlive its phase if
        // somebody (server) skips the expected PLAYING transition (e.g. the
        // match ends going LOBBY-bound) or the previous one races with a
        // tab-throttled setTimeout.
        const phase = p.length >= 1 ? p[0] : -1;
        world.clearExplosions();
        const wasRoundEnd = gamePhase === PHASE.ROUND_END || gamePhase === PHASE.MATCH_END;
        gamePhase = phase;
        if (wasRoundEnd && phase !== PHASE.ROUND_END && phase !== PHASE.MATCH_END) {
          hideRoundResult();
        }
        // Round counter: bump on every COUNTDOWN (which precedes each new
        // PLAYING round). Reset to 0 on LOBBY so the very first round of a
        // fresh match starts at index 0 again (so two consecutive matches on
        // the same seed share the round-0 palette rather than drifting).
        if (phase === PHASE.COUNTDOWN) {
          // First COUNTDOWN of a match: roundIdx is already 0 from the LOBBY
          // reset, so don't advance. Subsequent rounds increment.
          if (wasRoundEnd) roundIdx++;
          applyAmbianceForRound();
        } else if (phase === PHASE.LOBBY) {
          roundIdx = 0;
        }
        break;
      }
    }
  }

  // --- round-end result panel ----------------------------------------------
  let resultCard = null;
  function showRoundResult(winnerId) {
    hideRoundResult();
    const host = document.getElementById('overlay') || document.body;
    resultCard = document.createElement('div');
    resultCard.className = 'round-result';
    const winner = state.players.find((pl) => pl.id === winnerId);
    const COLORS = [
      '#e74c3c', '#3498db', '#2ecc71', '#f1c40f',
      '#9b59b6', '#1abc9c', '#e67e22', '#ecf0f1',
    ];
    if (winner && winnerId !== 0xff) {
      const colorHex = COLORS[(winner.id ?? winner.color ?? 0) & 7];
      resultCard.innerHTML = `
        <div class="round-result-title">ROUND OVER</div>
        <div class="round-result-row">
          <span class="round-result-dot" style="background:${colorHex}"></span>
          <span class="round-result-name">${nameForPid(winner.id)} WINS</span>
        </div>
      `;
    } else {
      resultCard.innerHTML = `
        <div class="round-result-title">ROUND OVER</div>
        <div class="round-result-row"><span class="round-result-name">DRAW</span></div>
      `;
    }
    host.appendChild(resultCard);
    requestAnimationFrame(() => resultCard.classList.add('round-result-in'));
  }
  function hideRoundResult() {
    // Defensive sweep: there should be at most one tracked card, but if a
    // race ever leaks a card into the DOM that we lost the handle on, this
    // ensures it gets cleared too rather than masking the live game.
    const orphans = document.querySelectorAll('.round-result');
    resultCard = null;
    for (const el of orphans) {
      el.classList.add('round-result-out');
      setTimeout(() => { try { el.remove(); } catch (_) { /* noop */ } }, 220);
    }
  }

  // Pixi ticker: animate sprites and reconcile state -> world every frame.
  app.ticker.add(() => {
    const now = performance.now();
    const dt = app.ticker.deltaMS;
    world.applyState(state);
    world.animate(now);
    world.followLocalPlayer();
    fx.step(dt);
    camera.step(dt);

    // Dust under a moving local player. Compare against last seen tile.
    const me = state.players.find((pl) => pl.id === world.localPid);
    if (me) {
      const dx = me.x - lastLocalX;
      const dy = me.y - lastLocalY;
      const moving = (dx * dx + dy * dy) > 0.001;
      if (moving && now - lastDustEmit > DUST_INTERVAL_MS && !window.bombmanLowFx) {
        fx.dust(me.x, me.y);
        lastDustEmit = now;
      }
      lastLocalX = me.x;
      lastLocalY = me.y;
    }
  });

  return {
    root,
    world,
    state,
    camera,
    fx,
    atlas,
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    // Late binding so hud + fx_hud can wire their target rect API after
    // boot() returns. main.js sets this once mountFxHud() is up.
    setHudApi(api) { hudApi = api; },
  };
}
