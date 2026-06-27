// Particle FX. Object-pooled, capped at FX_MAX_PARTICLES active. Each
// particle is a thin JS object whose Pixi node (Graphics) is reused — the
// pool never shrinks, so steady-state allocation is zero.
//
// All sprites live on the World's fxLayer so they paint above tiles/entities
// and inherit the world's scale (logical pixels in, screen pixels out).
//
// Particle lifetime is wall-clock; integration uses dtMs supplied by the
// Pixi ticker so animations freeze when the tab is hidden.

import { Container, Graphics, Sprite } from 'pixi.js';
import { TILE } from '../../shared/state.js';

const FX_MAX_PARTICLES = 256;
const GRAVITY = 0.00035; // logical px / ms^2 — gentle, falls noticeably over 400 ms

// Pickup colour palette by kind. Matches PICKUP enum; index 0 is unused.
const PICKUP_COLORS = [
  0xffffff, // NONE (unused)
  0xff5533, // FIRE
  0xffaa33, // BOMB
  0x33ff66, // SPEED
  0x33ccff, // KICK
  0xff33cc, // PUNCH
  0xcc99ff, // GHOST
  0xffee33, // SHIELD
  0x66ffcc, // LINE_BOMB
  0xff8866, // DASH
];

function rand(a, b) { return a + Math.random() * (b - a); }

export class FX {
  constructor(layer) {
    this.layer = layer || new Container();
    this.layer.label = 'fx-particles';

    // Pool: pre-allocated Graphics nodes, parked invisible until needed.
    // We keep two buckets so confetti (rectangles) and sparks (circles)
    // can share storage cheaply — every particle is just a Graphics we
    // .clear() + redraw on emit.
    this.pool = [];
    this.active = []; // {g, born, life, vx, vy, ax, ay, gravity, color, size, kind, alpha0}

    for (let i = 0; i < FX_MAX_PARTICLES; i++) {
      const g = new Graphics();
      g.visible = false;
      this.layer.addChild(g);
      this.pool.push(g);
    }

    // Picked-up icon mini-sprites: tracked separately because they tween
    // to a DOM target rather than fade in place. Capped to a handful.
    this.flyers = []; // { sprite, fromX, fromY, toX, toY, born, life, onArrive }
  }

  // --- pool helpers ---------------------------------------------------------

  _acquire() {
    // If the pool is exhausted, retire the oldest active particle. Capping
    // here is what keeps the FX bill bounded under heavy explosion spam.
    if (this.pool.length === 0) {
      const oldest = this.active.shift();
      if (!oldest) return null;
      oldest.g.visible = false;
      oldest.g.clear();
      this.pool.push(oldest.g);
    }
    const g = this.pool.pop();
    g.visible = true;
    g.alpha = 1;
    g.scale.set(1);
    g.rotation = 0;
    return g;
  }

  _release(p) {
    p.g.visible = false;
    p.g.clear();
    this.pool.push(p.g);
  }

  // --- emitters -------------------------------------------------------------

  // Outward spray of sparks + a center flash. (x,y) are tile coordinates;
  // we convert to logical pixels internally so callers can stay in tile
  // space (matches scene.js semantics).
  explosionBurst(tx, ty, power) {
    const cx = (tx + 0.5) * TILE;
    const cy = (ty + 0.5) * TILE;
    const now = performance.now();

    // Center flash: scales up + fades. White -> orange tint baked in via
    // the alpha curve (we just draw white and let the multiply fade).
    const fg = this._acquire();
    if (fg) {
      fg.clear();
      fg.circle(0, 0, TILE * 0.5).fill({ color: 0xfff2cc });
      fg.x = cx; fg.y = cy;
      this.active.push({
        g: fg, born: now, life: 280,
        vx: 0, vy: 0, gravity: 0,
        kind: 'flash', color: 0xfff2cc, size: TILE * 0.5, alpha0: 1,
      });
    }

    // Sparks: power * 8, scattered radially. Saturated orange/yellow with
    // a few smoke-grey ones for variety.
    const n = (power | 0) * 8;
    for (let i = 0; i < n; i++) {
      const g = this._acquire();
      if (!g) break;
      const angle = rand(0, Math.PI * 2);
      const speed = rand(0.04, 0.13); // logical px / ms
      const smoke = Math.random() < 0.2;
      const color = smoke ? 0x444444 : (Math.random() < 0.5 ? 0xff8833 : 0xffdd55);
      const size = smoke ? rand(1.5, 2.8) : rand(0.8, 1.6);
      g.clear().circle(0, 0, size).fill({ color });
      g.x = cx; g.y = cy;
      this.active.push({
        g, born: now, life: rand(280, 420),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        gravity: smoke ? GRAVITY * 0.3 : GRAVITY,
        kind: 'spark', color, size, alpha0: 1,
      });
    }
  }

  // A brick crumbling under a blast: 14 brown rectangles spraying outward
  // with gravity, plus a few darker dust circles that linger. Centred on
  // the tile so it reads as "this brick just shattered" even when the
  // flame sprite is painted on top.
  brickBreak(tx, ty) {
    const cx = (tx + 0.5) * TILE;
    const cy = (ty + 0.5) * TILE;
    const now = performance.now();
    const palette = [0x8b4513, 0x6b3410, 0xa0522d, 0x5c2e0c]; // brick browns
    for (let i = 0; i < 14; i++) {
      const g = this._acquire();
      if (!g) break;
      const color = palette[(Math.random() * palette.length) | 0];
      const w = rand(1.4, 2.6);
      const h = rand(1.4, 2.6);
      g.clear().rect(-w/2, -h/2, w, h).fill({ color });
      g.x = cx + rand(-2, 2);
      g.y = cy + rand(-2, 2);
      // Outward spray — full 360° so chain destruction reads as omnidirectional.
      const ang = Math.random() * Math.PI * 2;
      const sp = rand(0.04, 0.12);
      this.active.push({
        g, born: now, life: rand(380, 560),
        vx: Math.cos(ang) * sp,
        vy: Math.sin(ang) * sp,
        gravity: GRAVITY,
        kind: 'shard', color, size: Math.max(w, h), alpha0: 1,
      });
    }
    // Dust haze: 6 grey particles that hang briefly.
    for (let i = 0; i < 6; i++) {
      const g = this._acquire();
      if (!g) break;
      const size = rand(2.2, 3.4);
      g.clear().circle(0, 0, size).fill({ color: 0x5a4a3a });
      g.x = cx + rand(-4, 4);
      g.y = cy + rand(-4, 4);
      this.active.push({
        g, born: now, life: rand(420, 640),
        vx: rand(-0.015, 0.015),
        vy: rand(-0.04, -0.01),
        gravity: 0,
        kind: 'dust', color: 0x5a4a3a, size, alpha0: 0.55,
      });
    }
  }

  // Tiny puff under a moving player — 8 low-velocity dust particles.
  dust(tx, ty) {
    const cx = (tx + 0.5) * TILE;
    const cy = (ty + 0.9) * TILE; // feet, not center
    const now = performance.now();
    for (let i = 0; i < 8; i++) {
      const g = this._acquire();
      if (!g) break;
      const size = rand(0.7, 1.4);
      g.clear().circle(0, 0, size).fill({ color: 0x9a8d76 });
      g.x = cx + rand(-2, 2);
      g.y = cy;
      this.active.push({
        g, born: now, life: rand(180, 240),
        vx: rand(-0.02, 0.02),
        vy: rand(-0.04, -0.01),
        gravity: 0,
        kind: 'dust', color: 0x9a8d76, size, alpha0: 0.7,
      });
    }
  }

  // A pickup caught in a blast: a quick char/smoke puff at the pickup's
  // tile, no flying icon to the HUD (nobody benefited). Real (player-taken)
  // pickups deliberately have no FX — sound-only feedback, the HUD strip
  // already tracks counts.
  pickupBurn(tx, ty, kind) {
    const cx = (tx + 0.5) * TILE;
    const cy = (ty + 0.5) * TILE;
    const now = performance.now();
    // Charred-orange center disc that shrinks quickly.
    const fg = this._acquire();
    if (fg) {
      fg.clear();
      fg.circle(0, 0, TILE * 0.45).fill({ color: 0xff5511 });
      fg.x = cx; fg.y = cy;
      this.active.push({
        g: fg, born: now, life: 260,
        vx: 0, vy: 0, gravity: 0,
        kind: 'flash', color: 0xff5511, size: TILE * 0.45, alpha0: 0.85,
      });
    }
    // Smoke puff: 12 grey particles drifting up.
    const palette = [0x444444, 0x333333, 0x6a5a4a];
    for (let i = 0; i < 12; i++) {
      const g = this._acquire();
      if (!g) break;
      const color = palette[(Math.random() * palette.length) | 0];
      const size = rand(1.2, 2.4);
      g.clear().circle(0, 0, size).fill({ color });
      g.x = cx + rand(-3, 3);
      g.y = cy + rand(-3, 3);
      this.active.push({
        g, born: now, life: rand(420, 620),
        vx: rand(-0.02, 0.02),
        vy: rand(-0.07, -0.03),
        gravity: 0,
        kind: 'spark', color, size, alpha0: 0.6,
      });
    }
    void kind;
  }

  // A player caught in a blast: thicker fire-burst centered on the victim.
  // Visually distinct from generic `kill` so flame-deaths read differently
  // from sudden-death-wall deaths or other environmental kills.
  playerBurn(tx, ty, color = 0xff3344) {
    const cx = (tx + 0.5) * TILE;
    const cy = (ty + 0.5) * TILE;
    const now = performance.now();
    // Wide orange flash that fades over ~500 ms.
    const fg = this._acquire();
    if (fg) {
      fg.clear();
      fg.circle(0, 0, TILE * 0.7).fill({ color: 0xffaa33 });
      fg.x = cx; fg.y = cy;
      this.active.push({
        g: fg, born: now, life: 500,
        vx: 0, vy: 0, gravity: 0,
        kind: 'flash', color: 0xffaa33, size: TILE * 0.7, alpha0: 1,
      });
    }
    // Radial fire embers + smoke — 16 particles biased upward.
    for (let i = 0; i < 16; i++) {
      const g = this._acquire();
      if (!g) break;
      const a = (i / 16) * Math.PI * 2 + rand(-0.2, 0.2);
      const speed = rand(0.06, 0.14);
      const ember = Math.random() < 0.7;
      const c = ember ? (Math.random() < 0.5 ? 0xff6622 : 0xffcc55) : 0x555555;
      const size = rand(1.4, 2.6);
      g.clear().circle(0, 0, size).fill({ color: c });
      g.x = cx; g.y = cy;
      this.active.push({
        g, born: now, life: rand(450, 620),
        vx: Math.cos(a) * speed,
        vy: Math.sin(a) * speed - 0.04,  // bias up
        gravity: ember ? GRAVITY * 0.5 : 0,
        kind: 'spark', color: c, size, alpha0: 0.95,
      });
    }
    void color;
  }

  // Expanding+fading ring on a kill.
  kill(tx, ty, color = 0xff3344) {
    const g = this._acquire();
    if (!g) return;
    g.clear().circle(0, 0, 2).stroke({ width: 1.5, color });
    g.x = (tx + 0.5) * TILE;
    g.y = (ty + 0.5) * TILE;
    this.active.push({
      g, born: performance.now(), life: 380,
      vx: 0, vy: 0, gravity: 0,
      kind: 'ring', color, size: TILE * 1.2, alpha0: 1,
    });
  }

  // Celebration confetti — 100 small squares with horizontal drift and
  // gravity. (cx,cy) are pixel coords on the FX layer.
  confetti(cx, cy) {
    const now = performance.now();
    const palette = [0xff3344, 0xffdd44, 0x33ff77, 0x33aaff, 0xff66cc, 0xffffff];
    for (let i = 0; i < 100; i++) {
      const g = this._acquire();
      if (!g) break;
      const color = palette[(Math.random() * palette.length) | 0];
      const s = rand(2, 4);
      g.clear().rect(-s / 2, -s / 2, s, s).fill({ color });
      g.x = cx + rand(-TILE * 2, TILE * 2);
      g.y = cy + rand(-TILE, 0);
      g.rotation = rand(0, Math.PI * 2);
      this.active.push({
        g, born: now, life: rand(1400, 2200),
        vx: rand(-0.05, 0.05),
        vy: rand(-0.18, -0.08),
        gravity: GRAVITY * 0.5,
        kind: 'confetti', color, size: s, alpha0: 1,
        spin: rand(-0.01, 0.01),
      });
    }
  }

  // Animate a mini icon sprite from world coords to a DOM target rect.
  // The tween itself is driven by step() — we don't reach for the tween
  // util here because we want the flyer to share the FX pool's cap.
  flyToHud(tx, ty, atlas, kind, targetClientRect, onArrive) {
    if (!atlas || !atlas.pickups) return;
    const tex = atlas.pickups[kind] || atlas.pickups[0];
    const s = new Sprite(tex);
    s.width = TILE * 0.8;
    s.height = TILE * 0.8;
    s.anchor = { x: 0.5, y: 0.5 };
    s.x = (tx + 0.5) * TILE;
    s.y = (ty + 0.5) * TILE;
    this.layer.addChild(s);
    this.flyers.push({
      sprite: s,
      fromX: s.x, fromY: s.y,
      target: targetClientRect, // resolved on tick (DOM may move)
      born: performance.now(),
      life: 240,
      onArrive,
    });
  }

  // --- tick -----------------------------------------------------------------

  step(dtMs) {
    if (dtMs <= 0) return;
    const a = this.active;
    for (let i = a.length - 1; i >= 0; i--) {
      const p = a[i];
      const age = performance.now() - p.born;
      if (age >= p.life) {
        this._release(p);
        a.splice(i, 1);
        continue;
      }
      const u = age / p.life; // 0..1
      // Integrate motion.
      p.vy += p.gravity * dtMs;
      p.g.x += p.vx * dtMs;
      p.g.y += p.vy * dtMs;
      if (p.spin) p.g.rotation += p.spin * dtMs;

      // Per-kind visual update.
      switch (p.kind) {
        case 'flash':
          p.g.scale.set(1 + u * 2.6);
          p.g.alpha = (1 - u) * p.alpha0;
          // Color shift: white -> orange -> red -> smoke. We approximate
          // by re-tinting via the .tint slot (cheaper than re-drawing).
          p.g.tint = u < 0.25 ? 0xffffff
                   : u < 0.5 ? 0xff9933
                   : u < 0.75 ? 0xff3322
                   : 0x444444;
          break;
        case 'spark':
          p.g.alpha = (1 - u) * p.alpha0;
          break;
        case 'dust':
          p.g.alpha = (1 - u) * p.alpha0;
          p.g.scale.set(1 + u * 0.5);
          break;
        case 'ring':
          p.g.scale.set(0.3 + u * 3.0);
          p.g.alpha = (1 - u) * p.alpha0;
          break;
        case 'confetti':
          p.g.alpha = u < 0.85 ? p.alpha0 : (1 - u) / 0.15 * p.alpha0;
          break;
        case 'shard':
          // Brick chip: tumble (cheap rotation derived from age, no spin
          // field needed) and fade out over the last third of life.
          p.g.rotation = u * Math.PI * 2;
          p.g.alpha = u < 0.7 ? p.alpha0 : (1 - u) / 0.3 * p.alpha0;
          break;
      }
    }

    // Flyers: short tween to a DOM target. We re-resolve the target
    // rect every frame so the HUD can reflow without breaking the path.
    const fl = this.flyers;
    for (let i = fl.length - 1; i >= 0; i--) {
      const f = fl[i];
      const u = Math.min(1, (performance.now() - f.born) / f.life);
      // Convert the DOM rect's center to the FX layer's local coords by
      // inverting the layer's worldTransform.
      const cx = f.target.left + f.target.width * 0.5;
      const cy = f.target.top + f.target.height * 0.5;
      const local = this.layer.toLocal({ x: cx, y: cy });
      const e = 1 - (1 - u) * (1 - u); // outQuad
      f.sprite.x = f.fromX + (local.x - f.fromX) * e;
      f.sprite.y = f.fromY + (local.y - f.fromY) * e;
      f.sprite.alpha = 1 - u * 0.4;
      f.sprite.scale.set(1 - u * 0.5);
      if (u >= 1) {
        f.sprite.destroy();
        fl.splice(i, 1);
        if (f.onArrive) {
          try { f.onArrive(); } catch (err) { console.error('[fx] flyer', err); }
        }
      }
    }
  }

  // For test / shutdown — drains everything.
  clear() {
    for (const p of this.active) this._release(p);
    this.active.length = 0;
    for (const f of this.flyers) f.sprite.destroy();
    this.flyers.length = 0;
  }
}

export { PICKUP_COLORS };
