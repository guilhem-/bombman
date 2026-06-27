// Asset loader + atlas slicer. Pixi v8 API.
//
// We load five placeholder PNGs from /assets/sprites/ and slice each into
// named Texture handles the rest of the client can reach for. The slicing
// is hand-rolled because we don't ship JSON spritesheets — the placeholder
// generator just lays tiles out on a fixed grid.
//
// Atlas layouts (see scripts/make-placeholders.mjs):
//   tiles.png     128x128   4x4 grid of 32px tiles, rows=kinds cols=variants
//                           row 0 EMPTY, row 1 WALL, row 2 BRICK, row 3 RUBBLE
//                           4 variants per kind; world.js picks per cell.
//   players.png   128x256   4 dirs (cols) x 8 colors (rows), 32px   -> 8 colors * 4 dirs
//   bomb.png      128x32    4 frames of 32x32                       -> 4 textures
//   explosion.png 160x32    5 frames of 32x32                       -> 5 textures
//   pickup.png    320x32    10 kinds of 32x32, indexed by PICKUP    -> 10 textures
// Note: art is drawn at 2x the LOGICAL tile (16) for shaded pixel art. The
// renderer rescales sprites to TILE=16 at runtime — that's the standard
// pixel-art-at-2x trick. We slice at 32px stride here; world.js sets
// s.width = s.height = TILE so the textures land at the right size.

import { Assets, Texture, Rectangle, TextureSource } from 'pixi.js';

const SRC = {
  tiles:     '/assets/sprites/tiles.png',
  players:   '/assets/sprites/players.png',
  bomb:      '/assets/sprites/bomb.png',
  explosion: '/assets/sprites/explosion.png',
  pickup:    '/assets/sprites/pickup.png',
};

function slice(baseTex, x, y, w, h) {
  return new Texture({
    source: baseTex.source,
    frame: new Rectangle(x, y, w, h),
  });
}

export async function loadAtlas() {
  // Pixel-art: nearest-neighbour for everything we load.
  TextureSource.defaultOptions.scaleMode = 'nearest';

  const assets = await Assets.load(Object.values(SRC));
  const tilesTex     = assets[SRC.tiles];
  const playersTex   = assets[SRC.players];
  const bombTex      = assets[SRC.bomb];
  const explosionTex = assets[SRC.explosion];
  const pickupTex    = assets[SRC.pickup];

  // tiles[kind][variant] — rows are tile kinds (matches TILE_KIND), cols are
  // per-cell variants. world.js picks the variant via a stable hash of
  // (tx, ty, seed). The grid is 4×4 (4 kinds × 4 variants) but the structure
  // here is decoupled from the on-disk layout: bump TILE_VARIANTS and the
  // generator together and this slicer keeps working.
  const TILE_KINDS = 4;
  const TILE_VARIANTS = 4;
  const tiles = new Array(TILE_KINDS);
  for (let k = 0; k < TILE_KINDS; k++) {
    const row = new Array(TILE_VARIANTS);
    for (let v = 0; v < TILE_VARIANTS; v++) {
      row[v] = slice(tilesTex, v * 32, k * 32, 32, 32);
    }
    tiles[k] = row;
  }

  // players[color 0..7][dir 0..3]: rows are colors, cols are dirs.
  // Direction convention (matches movement bits in protocol):
  //   0 = up, 1 = down, 2 = left, 3 = right
  const players = new Array(8);
  for (let c = 0; c < 8; c++) {
    const row = new Array(4);
    for (let d = 0; d < 4; d++) {
      row[d] = slice(playersTex, d * 32, c * 32, 32, 32);
    }
    players[c] = row;
  }

  // bomb[0..3] — pulse animation frames.
  const bomb = new Array(4);
  for (let i = 0; i < 4; i++) bomb[i] = slice(bombTex, i * 32, 0, 32, 32);

  // explosion[0..4] — fireball animation frames.
  const explosion = new Array(5);
  for (let i = 0; i < 5; i++) explosion[i] = slice(explosionTex, i * 32, 0, 32, 32);

  // pickups[0..9] — index aligns with PICKUP enum from shared/state.js.
  const pickups = new Array(10);
  for (let i = 0; i < 10; i++) pickups[i] = slice(pickupTex, i * 32, 0, 32, 32);

  return { tiles, players, bomb, explosion, pickups };
}
