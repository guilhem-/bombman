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
import { AMBIANCES } from './ambiance.js';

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
    // Each cell also picks a stable variant index (0..N-1) so the same cell
    // always shows the same sub-style for its current kind. The pick is just
    // `(tx * P1) ^ (ty * P2)` — coordinate-only, so it stays the same across
    // STATE deltas (no shimmer between bricks) and the map looks varied.
    this.tileSprites = new Array(MAP_W * MAP_H);
    this.tileVariants = new Uint8Array(MAP_W * MAP_H);
    const variantCount = (atlas.tiles[TILE_KIND.EMPTY] || []).length || 1;
    for (let ty = 0; ty < MAP_H; ty++) {
      for (let tx = 0; tx < MAP_W; tx++) {
        const h = ((tx * 73856093) ^ (ty * 19349663)) >>> 0;
        const v = h % variantCount;
        const idx = ty * MAP_W + tx;
        this.tileVariants[idx] = v;
        const emptyVariants = atlas.tiles[TILE_KIND.EMPTY] || [];
        const s = new Sprite(emptyVariants[v] || emptyVariants[0]);
        s.x = tx * TILE;
        s.y = ty * TILE;
        s.width = TILE;
        s.height = TILE;
        this.tileLayer.addChild(s);
        this.tileSprites[idx] = s;
      }
    }

    // Sprite pools keyed by domain.
    this.playerSprites = new Map(); // id -> Sprite
    this.bombSprites = [];          // index-aligned with state.bombs
    this.pickupSprites = [];        // index-aligned with state.pickups
    this.explosions = [];           // { sprite, born, x, y }

    // pid -> chosen color (0..7). Populated by scene.js from LOBBY_ROSTER —
    // STATE doesn't carry color so we'd otherwise have to guess from pid,
    // which means the in-game character wouldn't match the colour the user
    // picked in the lobby.
    this.pidColor = new Map();

    // Active ambiance (one of AMBIANCES). Defaults to the neutral "stone"
    // look until scene.js picks the per-round one from (seed + round). Held
    // as a 4-entry tint array indexed by TILE_KIND so applyState's per-tile
    // loop is a single array lookup, not a property access.
    this._ambianceTints = [
      AMBIANCES[0].ground, AMBIANCES[0].wall,
      AMBIANCES[0].brick,  AMBIANCES[0].rubble,
    ];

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

  // Swap to a new ambiance (call from scene.js on round change). Updates
  // every tile sprite's tint immediately rather than waiting for the next
  // tile-state change — bricks/rubble that haven't moved would otherwise
  // keep the previous palette until they happen to flip kind.
  setAmbiance(amb) {
    this._ambianceTints = [amb.ground, amb.wall, amb.brick, amb.rubble];
    const tiles = this.state.tiles;
    const ts = this.tileSprites;
    for (let i = 0, n = tiles.length; i < n; i++) {
      ts[i].tint = this._ambianceTints[(tiles[i] & 0x0f) % 4] || 0xffffff;
    }
  }

  // Reconcile sprite layers against decoded GameState.
  applyState(gs) {
    // Tiles — cheap enough to refresh every tick (15*13 = 195 sprites).
    // For each cell we pick atlas.tiles[kind][variant] — kind comes from the
    // server, variant is pinned per-cell at construction so neighbouring
    // bricks (or walls) look different without flickering as STATE deltas
    // land.
    const tiles = gs.tiles;
    const ts = this.tileSprites;
    const ta = this.atlas.tiles;
    const tv = this.tileVariants;
    const tints = this._ambianceTints;
    for (let i = 0, n = tiles.length; i < n; i++) {
      const kind = tiles[i] & 0x0f;
      const variants = ta[kind] || ta[0];
      const tex = variants[tv[i]] || variants[0];
      const sp  = ts[i];
      if (sp.texture !== tex) sp.texture = tex;
      const tint = tints[kind] || 0xffffff;
      if (sp.tint !== tint) sp.tint = tint;
    }

    // Players: stable ids, pool by id, retire missing ones.
    const seen = new Set();
    for (const p of gs.players) {
      seen.add(p.id);
      let sp = this.playerSprites.get(p.id);
      if (!sp) {
        // Prefer the lobby-chosen color (cached from LOBBY_ROSTER); fall back
        // to pid if we somehow joined mid-match without a roster cached.
        const color = (this.pidColor.has(p.id) ? this.pidColor.get(p.id) : p.id) & 7;
        sp = new Sprite(this.atlas.players[color][1]); // start facing down
        sp.anchor.set(0.5);
        sp.width = TILE;
        sp.height = TILE;
        sp._color = color;
        sp._dir = 1;
        this.entityLayer.addChild(sp);
        this.playerSprites.set(p.id, sp);
      } else if (this.pidColor.has(p.id) && sp._color !== (this.pidColor.get(p.id) & 7)) {
        // Color changed (e.g. fresh LOBBY_ROSTER landed after the sprite was
        // created). Re-skin in place — same sprite, new texture set.
        const color = this.pidColor.get(p.id) & 7;
        sp._color = color;
        sp.texture = this.atlas.players[color][sp._dir | 0];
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

  // Bomb-icon-to-flame handoff: at the exact moment a bomb detonates the
  // server removes it from STATE.bombs and emits EVT_EXPLOSION. To avoid a
  // 1-frame visual gap where the bomb sprite winks out before the flame
  // sprite winks in, we re-purpose the bomb's existing sprite as the
  // explosion's centre tile. Same Pixi sprite, swapped texture, same
  // lifecycle as the rest of the blast — visually it's a smooth handoff.
  // Returns true if a bomb sprite was consumed at (tx,ty).
  consumeBombSpriteAt(tx, ty, nowMs) {
    const cx = (tx + 0.5) * TILE;
    const cy = (ty + 0.5) * TILE;
    for (let i = 0; i < this.bombSprites.length; i++) {
      const s = this.bombSprites[i];
      if (Math.abs(s.x - cx) < 0.5 && Math.abs(s.y - cy) < 0.5) {
        this.bombSprites.splice(i, 1);
        s.texture = this.atlas.explosion[0];
        this.explosions.push({ sprite: s, born: nowMs, x: tx, y: ty });
        return true;
      }
    }
    return false;
  }

  // Spawn an explosion centred on (tx,ty). `reaches` is [east, west, south,
  // north] — the number of tiles past centre where flame is placed in each
  // direction, computed authoritatively by the server. The client paints
  // exactly those tiles: no local geometry, no tile-state reads. This avoids
  // the chain-detonation race where the client's tile view lags one STATE
  // behind the server (it could over- or under-shoot brick stoppers).
  addExplosion(tx, ty, reaches, nowMs) {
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
    // Centre tile: prefer to morph the bomb's existing sprite into the flame
    // so there's no 1-frame gap. Fallback to a fresh sprite if no bomb is
    // there (chain explosion from a bomb that was somewhere else, etc.).
    if (!this.consumeBombSpriteAt(tx, ty, nowMs)) place(tx, ty);
    const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
    for (let d = 0; d < 4; d++) {
      const [dx, dy] = dirs[d];
      const reach = reaches[d] | 0;
      for (let r = 1; r <= reach; r++) place(tx + dx * r, ty + dy * r);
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
