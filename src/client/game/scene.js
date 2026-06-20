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
import { OP } from '../../shared/opcodes.js';
import { newGameState, decodeState, TILE } from '../../shared/state.js';
import { Audio } from '../audio.js';
import { attachTransitions, irisWipe, flash } from '../ui/transitions.js';

// EVENT kinds — mirrored from protocol.md.
const EVT = {
  BOMB_PLACED: 0,
  EXPLOSION:   1,
  KILL:        2,
  PICKUP_TAKEN:3,
  ROUND_END:   4,
  MODE_CHANGE: 5,
};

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
  sock.on(OP.STATE, (payload) => {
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
  });

  // External event listeners (hud, etc).
  const listeners = new Set();
  let hudApi = null; // set by setHudApi() so fx can target avatar rects

  // Track local player's previous position to throw dust on actual motion
  // rather than every state apply.
  let lastLocalX = -1;
  let lastLocalY = -1;
  let lastDustEmit = 0;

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
        world.addExplosion(tx, ty, power, now);
        // Decorative: burst + screen shake are skipped in low-FX mode.
        if (!window.bombmanLowFx) {
          fx.explosionBurst(tx, ty, power);
          camera.shake(power * 1.5, 200);
        }
        Audio.duck(0.5, 220);
        Audio.play3D('explosion', tx, ty, L.x, L.y);
        break;
      }
      case EVT.KILL: {
        // [byId, victimId]
        const victimId = p.length >= 2 ? p[1] : -1;
        const victim = state.players.find((pl) => pl.id === victimId);
        const color = victim ? (0xff0000 | ((victim.id * 30) & 0xff) << 8) : 0xff3344;
        if (victim && !window.bombmanLowFx) fx.kill(victim.x, victim.y, color);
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
        // [playerId, tx, ty, kind]
        if (p.length < 4) break;
        const pid = p[0], tx = p[1], ty = p[2], kind = p[3];
        if (!window.bombmanLowFx) fx.pickupGlow(tx, ty, kind);
        Audio.play3D('pickup', tx, ty, L.x, L.y);
        // Fly an icon to the avatar row.
        if (hudApi && !window.bombmanLowFx) {
          const rect = hudApi.rectForPlayer(pid);
          if (rect) fx.flyToHud(tx, ty, atlas, kind, rect);
        }
        break;
      }
      case EVT.ROUND_END: {
        // [winnerId]
        const winnerId = p.length >= 1 ? p[0] : -1;
        if (!window.bombmanLowFx) camera.shake(6, 600);
        Audio.duck(0.8, 600);
        Audio.playMusicCrossfade('victory', 600);
        // Burst confetti at the world center — celebration, drop in low-FX.
        if (!window.bombmanLowFx) {
          const cx = (15 * TILE) / 2;
          const cy = (13 * TILE) / 2;
          fx.confetti(cx, cy);
        }
        irisWipe(800, 'out').then(() => {
          if (hudApi && hudApi.resetRoundTimer) hudApi.resetRoundTimer(state.tick);
          irisWipe(700, 'in').catch(() => {});
          Audio.playMusicCrossfade('classic', 900);
        }).catch(() => {});
        console.log('[scene] round end', winnerId);
        break;
      }
      case EVT.MODE_CHANGE:
        // HUD listens via onEvent() below.
        break;
      case EVT.PHASE_CHANGE: {
        // Wipe leftover flame sprites whenever we leave PLAYING so the
        // next round's first frame starts visually clean.
        const phase = p.length >= 1 ? p[0] : -1;
        if (phase === 1 /* COUNTDOWN */ || phase === 3 /* ROUND_END */
            || phase === 0 /* LOBBY */ || phase === 4 /* MATCH_END */) {
          world.clearExplosions();
        }
        break;
      }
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
