// World renderer. Owns the three sprite layers and reconciles them against
// the latest decoded GameState on every applyState() call. Sprite pools are
// keyed by stable ids (players) or by index (bombs, pickups — short arrays
// that the server is allowed to compact between ticks).
//
// Coordinate system: the world is 15x13 tiles of 16 logical pixels each =
// 240x208 logical pixels. The container's own scale lifts that to the screen
// size. We do nearest-neighbour scaling so the placeholder art stays crisp.

import { Container, Sprite, Graphics } from 'pixi.js';
import { MAP_W, MAP_H, TILE, TILE_KIND } from '../../shared/state.js';

const LOGICAL_W = MAP_W * TILE;
const LOGICAL_H = MAP_H * TILE;

// Animation timing.
const BOMB_PULSE_HZ = 6;        // bomb frame swap rate
const EXPLOSION_LIFE_MS = 300;  // total spritely life of one explosion sprite
const EXPLOSION_FRAMES = 5;

export class World extends Container {
  constructor(atlas, state) {
    super();
    this.label = 'world';
    this.atlas = atlas;
    this.state = state;
    this.localPid = -1; // set later by scene once WELCOME arrives

    // Three vertically stacked sprite layers.
    this.tileLayer   = new Container(); this.tileLayer.label   = 'tiles';
    this.entityLayer = new Container(); this.entityLayer.label = 'entities';
    this.fxLayer     = new Container(); this.fxLayer.label     = 'fx';
    this.addChild(this.tileLayer, this.entityLayer, this.fxLayer);

    // Tile sprites are a fixed grid — preallocate once, swap texture in-place.
    this.tileSprites = new Array(MAP_W * MAP_H);
    for (let ty = 0; ty < MAP_H; ty++) {
      for (let tx = 0; tx < MAP_W; tx++) {
        const s = new Sprite(atlas.tiles[TILE_KIND.EMPTY]);
        s.x = tx * TILE;
        s.y = ty * TILE;
        s.width = TILE;
        s.height = TILE;
        this.tileLayer.addChild(s);
        this.tileSprites[ty * MAP_W + tx] = s;
      }
    }

    // Sprite pools keyed by domain.
    this.playerSprites = new Map(); // id -> Sprite
    this.bombSprites = [];          // index-aligned with state.bombs
    this.pickupSprites = [];        // index-aligned with state.pickups
    this.explosions = [];           // { sprite, born, x, y }

    // Viewport state (filled by fit()).
    this.viewportW = LOGICAL_W;
    this.viewportH = LOGICAL_H;
    this.scaleK = 1;
  }

  // Fit world container into a screen rect. Centers and scales uniformly.
  // Returns the chosen integer-ish scale so HUD can place itself.
  fit(screenW, screenH) {
    const k = Math.max(1, Math.min(screenW / LOGICAL_W, screenH / LOGICAL_H));
    this.scaleK = k;
    this.scale.set(k);
    this.viewportW = screenW;
    this.viewportH = screenH;
    this.x = (screenW - LOGICAL_W * k) / 2;
    this.y = (screenH - LOGICAL_H * k) / 2;
    return k;
  }

  // Reconcile sprite layers against decoded GameState.
  applyState(gs) {
    // Tiles — cheap enough to refresh every tick (15*13 = 195 sprites).
    const tiles = gs.tiles;
    const ts = this.tileSprites;
    const ta = this.atlas.tiles;
    for (let i = 0, n = tiles.length; i < n; i++) {
      const kind = tiles[i];
      // EMPTY=0 WALL=1 BRICK=2 RUBBLE=3 — atlas indices 0..3 match by design.
      const tex = ta[kind & 0x0f] || ta[0];
      if (ts[i].texture !== tex) ts[i].texture = tex;
    }

    // Players: stable ids, pool by id, retire missing ones.
    const seen = new Set();
    for (const p of gs.players) {
      seen.add(p.id);
      let sp = this.playerSprites.get(p.id);
      if (!sp) {
        const color = p.id & 7; // map id -> color slot 0..7
        sp = new Sprite(this.atlas.players[color][1]); // start facing down
        sp.anchor.set(0.5);
        sp.width = TILE;
        sp.height = TILE;
        sp._color = color;
        sp._dir = 1;
        this.entityLayer.addChild(sp);
        this.playerSprites.set(p.id, sp);
      }
      // Server reports tile-centered float coords (e.g. 1.5, 11.5). With
      // anchor 0.5 the sprite's centre lands on the cell centre.
      sp.x = p.x * TILE;
      sp.y = p.y * TILE;
      // ghost flag -> half alpha. flags bit 0 = alive, bit 1 = ghost, bit 2 = shield (advisory).
      sp.alpha = (p.flags & 0x02) ? 0.45 : 1;
      sp.visible = (p.hp > 0);
    }
    for (const [id, sp] of this.playerSprites) {
      if (!seen.has(id)) {
        sp.destroy();
        this.playerSprites.delete(id);
      }
    }

    // Bombs: shrink/grow pool to match count. State order isn't stable but
    // bombs are visually interchangeable (they animate by age, not identity).
    this._syncIndexedPool(gs.bombs, this.bombSprites, (b) => {
      const s = new Sprite(this.atlas.bomb[0]);
      s.anchor.set(0.5);
      s.width = TILE;
      s.height = TILE;
      this.entityLayer.addChild(s);
      return s;
    }, (s, b) => {
      // Bombs are also tile-centered floats from the server (see game.c).
      s.x = b.x * TILE;
      s.y = b.y * TILE;
    });

    // Pickups, same pattern. Server sends integer tile indices (tx, ty)
    // so we centre them ourselves on the cell midpoint.
    this._syncIndexedPool(gs.pickups, this.pickupSprites, (pu) => {
      const s = new Sprite(this.atlas.pickups[0]);
      s.anchor.set(0.5);
      s.width = TILE;
      s.height = TILE;
      this.entityLayer.addChild(s);
      return s;
    }, (s, pu) => {
      s.x = (pu.tx + 0.5) * TILE;
      s.y = (pu.ty + 0.5) * TILE;
      const tex = this.atlas.pickups[pu.kind] || this.atlas.pickups[0];
      if (s.texture !== tex) s.texture = tex;
    });
  }

  _syncIndexedPool(items, pool, factory, update) {
    while (pool.length < items.length) pool.push(factory(items[pool.length]));
    while (pool.length > items.length) {
      const s = pool.pop();
      s.destroy();
    }
    for (let i = 0; i < items.length; i++) update(pool[i], items[i]);
  }

  // Drive bomb pulse + explosion frames every Pixi tick.
  // dtMs is the elapsed wall-clock since last call.
  animate(nowMs) {
    // Bomb pulse: cycle through 4 frames at BOMB_PULSE_HZ.
    const phase = ((nowMs * BOMB_PULSE_HZ / 1000) | 0) % 4;
    const tex = this.atlas.bomb[phase];
    for (const s of this.bombSprites) {
      if (s.texture !== tex) s.texture = tex;
    }

    // Explosions: per-sprite age, retire when life elapsed.
    const fx = this.explosions;
    for (let i = fx.length - 1; i >= 0; i--) {
      const e = fx[i];
      const t = nowMs - e.born;
      if (t >= EXPLOSION_LIFE_MS) {
        e.sprite.destroy();
        fx.splice(i, 1);
        continue;
      }
      const frame = Math.min(EXPLOSION_FRAMES - 1,
        ((t / EXPLOSION_LIFE_MS) * EXPLOSION_FRAMES) | 0);
      const ftex = this.atlas.explosion[frame];
      if (e.sprite.texture !== ftex) e.sprite.texture = ftex;
    }
  }

  // Drop every active explosion sprite immediately. Called on phase changes
  // (COUNTDOWN / new round starts) so stale flame from the previous round
  // doesn't ghost over the freshly regenerated map. Without this, the 300 ms
  // tail of an end-of-round chain can leak into the next round's first frame.
  clearExplosions() {
    for (const e of this.explosions) {
      try { e.sprite.destroy(); } catch (_) { /* noop */ }
    }
    this.explosions.length = 0;
  }

  // Spawn an explosion centered on (tx,ty) reaching up to `power` tiles in
  // each cardinal direction. Mirrors the server's blast_tile rules: walls
  // block the flame outright (no sprite past them), bricks burn once and stop
  // the wave. Reads `this.state.tiles` — the tile mutation from this exact
  // EVT_EXPLOSION lands in the same STATE batch, so by the time the client
  // observes the EVENT the brick is already EMPTY; we look at the tile AS WAS
  // by treating a freshly-emptied tile as still-broken (sprite + stop).
  addExplosion(tx, ty, power, nowMs) {
    const place = (cx, cy) => {
      if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return;
      const s = new Sprite(this.atlas.explosion[0]);
      s.anchor.set(0.5);
      s.x = (cx + 0.5) * TILE;
      s.y = (cy + 0.5) * TILE;
      s.width = TILE;
      s.height = TILE;
      this.fxLayer.addChild(s);
      this.explosions.push({ sprite: s, born: nowMs, x: cx, y: cy });
    };
    // Server emits EVENT before the new STATE, so this.state.tiles still
    // reflects the PRE-blast layout when this handler runs — read it.
    const tiles = this.state && this.state.tiles;
    const tileAt = (cx, cy) => {
      if (!tiles) return TILE_KIND.EMPTY;
      if (cx < 0 || cy < 0 || cx >= MAP_W || cy >= MAP_H) return TILE_KIND.WALL;
      return tiles[cy * MAP_W + cx];
    };
    place(tx, ty);
    const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
    for (const [dx, dy] of dirs) {
      for (let r = 1; r <= power; r++) {
        const cx = tx + dx * r, cy = ty + dy * r;
        const k = tileAt(cx, cy);
        if (k === TILE_KIND.WALL) break;        // hard wall: no flame
        place(cx, cy);                           // paint flame on this tile
        if (k === TILE_KIND.BRICK || k === TILE_KIND.RUBBLE) break; // burns then stops
      }
    }
  }

  // Camera follow: only useful if mapW > viewport tiles, but the standard
  // map fits in 240x208 logical so this is a no-op in classic mode. Kept
  // here as a hook for future larger maps.
  followLocalPlayer() {
    if (this.localPid < 0) return;
    const me = this.state.players.find((p) => p.id === this.localPid);
    if (!me) return;
    const tilesAcrossX = this.viewportW / (TILE * this.scaleK);
    const tilesAcrossY = this.viewportH / (TILE * this.scaleK);
    if (MAP_W <= tilesAcrossX && MAP_H <= tilesAcrossY) return; // fits, nothing to scroll
    const cx = me.x * TILE * this.scaleK;
    const cy = me.y * TILE * this.scaleK;
    this.x = Math.max(this.viewportW - LOGICAL_W * this.scaleK,
      Math.min(0, this.viewportW / 2 - cx));
    this.y = Math.max(this.viewportH - LOGICAL_H * this.scaleK,
      Math.min(0, this.viewportH / 2 - cy));
  }
}
