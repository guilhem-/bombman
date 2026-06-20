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

  // Pulsing aura under a pickup so it's hard to miss. We register it as a
  // long-lived particle that fades in/out repeatedly — the pulse comes
  // from the size update in step().
  pickupGlow(tx, ty, kind) {
    const g = this._acquire();
    if (!g) return;
    const color = PICKUP_COLORS[kind & 0x0f] || 0xffffff;
    const r = TILE * 0.45;
    g.clear().circle(0, 0, r).fill({ color, alpha: 0.6 });
    g.x = (tx + 0.5) * TILE;
    g.y = (ty + 0.5) * TILE;
    this.active.push({
      g, born: performance.now(), life: 1200,
      vx: 0, vy: 0, gravity: 0,
      kind: 'pulse', color, size: r, alpha0: 0.6,
    });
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
        case 'pulse': {
          // Two-cycle pulse over its life so the pickup throbs.
          const phase = (Math.sin(u * Math.PI * 4) + 1) * 0.5;
          p.g.scale.set(0.85 + phase * 0.35);
          p.g.alpha = (0.35 + phase * 0.45) * (1 - u * 0.5);
          break;
        }
        case 'ring':
          p.g.scale.set(0.3 + u * 3.0);
          p.g.alpha = (1 - u) * p.alpha0;
          break;
        case 'confetti':
          p.g.alpha = u < 0.85 ? p.alpha0 : (1 - u) / 0.15 * p.alpha0;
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
