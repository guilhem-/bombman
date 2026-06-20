// Test: blast invariants from SPEC.md §5.
//
//   - A single bomb destroys AT MOST one BRICK per direction.
//   - Total bricks destroyed by one bomb ≤ 4.
//   - Flame never crosses a WALL.
//
// We can't see the flame directly (no per-tile flame event), but the BRICK
// transitions are observable via the tile delta in STATE between the tick
// before and the tick after the EXPLOSION event.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, readyAndStartMatch, sleep, EVT } from '../lib/client.mjs';
import { TILE_KIND, MAP_W, MAP_H } from '../../src/shared/state.js';

const BIT_BOMB  = 1 << 4;
const BIT_RIGHT = 1 << 3;
const BIT_DOWN  = 1 << 1;

export async function run() {
  const PORT = 8100;
  const srv = await startServer({ port: PORT, mode: 0 });
  const c0 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'c0' });
  // Lobby gate needs ≥ 2 active slots — quiet second human at the opposite
  // corner that does nothing. Power=1 blast can't reach them anyway.
  const c1 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'c1' });

  // Attach the EXPLOSION listener BEFORE we cause any events. Only count
  // the FIRST explosion from c0's own bomb (filter via BOMB_PLACED owner).
  let sawExplosion = false;
  let myBombTx = -1, myBombTy = -1;
  c0.onDecoded('event', (e) => {
    if (e.kind === EVT.BOMB_PLACED && e.ownerId === 0) {
      myBombTx = e.tx; myBombTy = e.ty;
    } else if (e.kind === EVT.EXPLOSION && !sawExplosion
               && e.tx === myBombTx && e.ty === myBombTy) {
      sawExplosion = true;
    }
  });

  try {
    await Promise.all([c0.connect(), c1.connect()]);
    const wp0 = awaitWelcome(c0, 1500);
    const wp1 = awaitWelcome(c1, 1500);
    c0.sendHello('inspect', 0, 0);
    c1.sendHello('quiet',   1, 0);
    await Promise.all([wp0, wp1]);
    await readyAndStartMatch([c0, c1], 6000);
    await sleep(150);

    // Walk off the corner into the brick-dense interior so the blast has a
    // realistic chance of hitting bricks in multiple directions. Target
    // tile is around (3,3) — middle of the NW quadrant, dense with bricks.
    c0.sendInput(BIT_RIGHT);
    await sleep(550);     // ~16 ticks at speed=2 → +2 tiles east
    c0.sendInput(BIT_DOWN);
    await sleep(550);     // +2 tiles south
    c0.sendInput(0);
    await sleep(120);     // let the player settle on the grid

    // Capture the pre-bomb map AFTER walking — the brick at the player's
    // destination might have been destroyed by an earlier action, so we
    // snapshot here, not before.
    const tilesBefore = new Uint8Array(c0.gs.tiles);
    // Bomb origin: read player's actual settled tile from STATE.
    const me = c0.gs.players.find(p => p.id === 0);
    if (!me) throw new Error('player 0 not in STATE');
    // Server uses int division (truncate) on x16/TILE to choose the bomb's
    // tile; mirror with Math.floor — Math.round() drifts on half-tile centres.
    const bomb_tx = Math.floor(me.x);
    const bomb_ty = Math.floor(me.y);

    // Drop a bomb at the current tile.
    c0.sendInput(BIT_BOMB);
    await sleep(60);
    c0.sendInput(0);

    // Wait for the explosion + a 1-s keyframe window so the dirty range
    // definitely reflects the post-blast map. Fuse is 3 s; budget 4.5 s.
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline && !sawExplosion) await sleep(100);
    if (!sawExplosion) throw new Error('no EXPLOSION within 4.5 s');
    await sleep(1100);

    // Count BRICK→EMPTY transitions per direction relative to the bomb's
    // origin tile.
    let east = 0, west = 0, south = 0, north = 0, total = 0;
    let crossedWall = false;

    for (let i = 0; i < MAP_W * MAP_H; i++) {
      if (tilesBefore[i] !== TILE_KIND.BRICK) continue;
      if (c0.gs.tiles[i] === TILE_KIND.BRICK) continue;     // unchanged
      total++;
      const tx = i % MAP_W, ty = (i / MAP_W) | 0;
      if (ty === bomb_ty) {
        if (tx > bomb_tx) east++;
        else if (tx < bomb_tx) west++;
        else { /* same tile — shouldn't happen, bomb sits on EMPTY */ }
      } else if (tx === bomb_tx) {
        if (ty > bomb_ty) south++;
        else if (ty < bomb_ty) north++;
      } else {
        // Off-axis brick destroyed — must be from a CHAIN (unlikely first
        // round) or a stray flame, which would be a spec violation.
        crossedWall = true;
      }
    }

    if (east   > 1) throw new Error(`east bricks destroyed: ${east} (>1)`);
    if (west   > 1) throw new Error(`west bricks destroyed: ${west} (>1)`);
    if (south  > 1) throw new Error(`south bricks destroyed: ${south} (>1)`);
    if (north  > 1) throw new Error(`north bricks destroyed: ${north} (>1)`);
    if (total  > 4) throw new Error(`total bricks destroyed: ${total} (>4)`);
    if (crossedWall) throw new Error('off-axis brick destroyed — flame crossed a wall');

    // At least one direction must have actually been blocked by a BRICK
    // (otherwise the test is testing nothing — but spawn (1,1) is wedged
    // with the +x and +y open, so we expect at least 1 brick down OR right).
    if (total < 1) {
      throw new Error('no brick destroyed at all — spawn corner has no adjacent bricks?');
    }
  } finally {
    c0.close();
    c1.close();
    srv.kill();
  }
}
