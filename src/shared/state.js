// Canonical client-side game-state model and STATE-packet decoder.
//
// The server (C, on ESP32-C3) is authoritative and emits STATE packets per
// the wire protocol in ./protocol.md. This module owns the JS-side view of
// that state: constants, enums, a zero-allocation-ish factory, and an
// in-place decoder. Encoding lives in the C server — JS only decodes.

export const TICK_HZ = 30;
export const MAP_W = 15;
export const MAP_H = 13;
export const TILE = 16;            // logical sub-tile units per tile
export const MAX_PLAYERS = 8;
export const BOMB_FUSE_TICKS = 90; // 3 seconds at 30 Hz — long enough to escape a wide blast

export const TILE_KIND = Object.freeze({
  EMPTY: 0,
  WALL: 1,
  BRICK: 2,
  RUBBLE: 3,
});

// Player flags bitfield — mirrors server-c/src/game.h.
export const PF = Object.freeze({
  ALIVE:     0x01,
  GHOST:     0x02,
  SHIELD:    0x04,
  KICK:      0x08,
  PUNCH:     0x10,
  LINE_BOMB: 0x20,
  DASH:      0x40,
});
export const PF_ALIVE = PF.ALIVE;

export const PICKUP = Object.freeze({
  NONE: 0,
  FIRE: 1,
  BOMB: 2,
  SPEED: 3,
  KICK: 4,
  PUNCH: 5,
  GHOST: 6,
  SHIELD: 7,
  LINE_BOMB: 8,
  DASH: 9,
});

/**
 * Build a fresh game-state object. `seed` and `mode` come from WELCOME.
 * The tile array is preallocated so steady-state ticks do no GC.
 */
export function newGameState(seed, mode) {
  return {
    tick: 0,
    seed: seed >>> 0,
    mode: mode | 0,
    phase: 'lobby', // 'lobby' | 'playing' | 'round_end'
    players: [],    // {id, x, y, flags, hp}
    bombs: [],      // {x, y, fuse, power}
    pickups: [],    // {tx, ty, kind}
    tiles: new Uint8Array(MAP_W * MAP_H),
  };
}

// --- RLE used by the mapDirty block in STATE ---------------------------
// Encoding: pairs of [count:u8, value:u8]. count==0 is reserved/invalid.
function rleDecodeInto(src, srcOff, srcLen, dst, dstOff) {
  let s = srcOff;
  let d = dstOff;
  const end = srcOff + srcLen;
  while (s < end) {
    const count = src[s++];
    const value = src[s++];
    for (let i = 0; i < count; i++) dst[d++] = value;
  }
  return d - dstOff;
}

/**
 * Decode a STATE buffer (opcode 0x04) into `gs` in place.
 * Returns the number of bytes consumed (== buf.byteLength on success).
 *
 * `buf` may be an ArrayBuffer, Uint8Array, or DataView. All multi-byte
 * fields are little-endian (see protocol.md).
 */
export function decodeState(buf, gs) {
  const u8 = buf instanceof Uint8Array
    ? buf
    : buf instanceof ArrayBuffer
      ? new Uint8Array(buf)
      : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let p = 0;

  const op = u8[p++];
  if (op !== 0x04) throw new Error(`decodeState: wrong opcode 0x${op.toString(16)}`);

  gs.tick = dv.getUint16(p, true); p += 2;

  // Players
  const nPlayers = u8[p++];
  if (gs.players.length !== nPlayers) gs.players.length = nPlayers;
  for (let i = 0; i < nPlayers; i++) {
    const id    = u8[p++];
    const x16   = dv.getInt16(p, true); p += 2;
    const y16   = dv.getInt16(p, true); p += 2;
    const flags = u8[p++];
    const hp    = u8[p++];
    const slot = gs.players[i] || (gs.players[i] = {});
    slot.id = id;
    slot.x = x16 / 16;
    slot.y = y16 / 16;
    slot.flags = flags;
    slot.hp = hp;
  }

  // Bombs
  const nBombs = u8[p++];
  if (gs.bombs.length !== nBombs) gs.bombs.length = nBombs;
  for (let i = 0; i < nBombs; i++) {
    const x16   = dv.getInt16(p, true); p += 2;
    const y16   = dv.getInt16(p, true); p += 2;
    const fuse  = u8[p++];
    const power = u8[p++];
    const slot = gs.bombs[i] || (gs.bombs[i] = {});
    slot.x = x16 / 16;
    slot.y = y16 / 16;
    slot.fuse = fuse;
    slot.power = power;
  }

  // Pickups
  const nPickups = u8[p++];
  if (gs.pickups.length !== nPickups) gs.pickups.length = nPickups;
  for (let i = 0; i < nPickups; i++) {
    const tx   = u8[p++];
    const ty   = u8[p++];
    const kind = u8[p++];
    const slot = gs.pickups[i] || (gs.pickups[i] = {});
    slot.tx = tx;
    slot.ty = ty;
    slot.kind = kind;
  }

  // Map dirty block (RLE)
  const dirtyOffset = dv.getUint16(p, true); p += 2;
  const dirtyLen    = dv.getUint16(p, true); p += 2;
  if (dirtyLen > 0) {
    rleDecodeInto(u8, p, dirtyLen, gs.tiles, dirtyOffset);
    p += dirtyLen;
  }

  return p;
}
