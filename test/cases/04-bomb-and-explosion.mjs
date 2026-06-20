// Test: bomb placement, explosion event, brick destruction.
//
// 1 client, 0 bots. Press bomb for one tick, then release. Within 90 ticks
// we should observe BOMB_PLACED + EXPLOSION events and at least one BRICK
// tile near the bomb should become EMPTY.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, readyAndStartMatch, sleep, EVT } from '../lib/client.mjs';
import { TILE_KIND, MAP_W, MAP_H } from '../../src/shared/state.js';

const BIT_RIGHT = 1 << 3;
const BIT_DOWN  = 1 << 1;
const BIT_BOMB  = 1 << 4;

export async function run() {
  const PORT = 8094;
  // Pin seed=34 — playing-phase map has (1,3) = BRICK so a bomb dropped
  // at (1,2) with power=1 reliably destroys one brick (south arm).
  const srv = await startServer({ port: PORT, mode: 0, seed: 34 });
  const c0 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'c0' });
  // Lobby gate requires ≥ 2 active slots — add a quiet second human at the
  // far corner so the round starts. Their idle player won't reach c0 in
  // time to interfere with the brick-destruction assertion.
  const c1 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'c1' });
  const events = [];
  c0.onDecoded('event', (e) => events.push(e));
  try {
    await Promise.all([c0.connect(), c1.connect()]);
    const wp0 = awaitWelcome(c0, 1000);
    const wp1 = awaitWelcome(c1, 1000);
    c0.sendHello('bomber', 0, 0);
    c1.sendHello('quiet',  1, 0);
    await Promise.all([wp0, wp1]);

    // Ready gate: both humans ready → toggle ready, await countdown→MATCH.
    await readyAndStartMatch([c0, c1], 6000);

    // Let the player spawn into STATE and capture the initial tile map.
    await sleep(200);

    // Player 0 spawns at tile (1,1). Walk south one tile so the bomb lands
    // at (1,2) — with seed=34 the tile (1,3) is BRICK, so a power=1 blast
    // south arm reliably destroys at least one brick (the test's contract).
    c0.sendInput(BIT_DOWN);
    await sleep(500);
    c0.sendInput(0);
    await sleep(150);

    // Snapshot tiles AFTER the player has settled into its bombing spot.
    // (Walking doesn't change tiles, so this still captures the pre-bomb
    // map.)
    const tilesBefore = new Uint8Array(c0.gs.tiles);

    // Press bomb for ~1 tick (~33 ms), then release. Edge-trigger fires
    // place-on-rising-edge in the server.
    c0.sendInput(BIT_BOMB);
    await sleep(60);
    c0.sendInput(0);

    // Wait up to 4.5 seconds — fuse is 3 s, plus the bomb-place edge takes
    // a tick or two to register and STATE arrives shortly after EVENT.
    const deadline = Date.now() + 4500;
    let sawPlaced = false, sawExplosion = false;
    while (Date.now() < deadline) {
      sawPlaced    = sawPlaced    || events.some((e) => e.kind === EVT.BOMB_PLACED);
      sawExplosion = sawExplosion || events.some((e) => e.kind === EVT.EXPLOSION);
      if (sawPlaced && sawExplosion) break;
      await sleep(50);
    }
    if (!sawPlaced)    throw new Error('no BOMB_PLACED event within 4.5 s');
    if (!sawExplosion) throw new Error('no EXPLOSION event within 4.5 s');

    // Give the server one more keyframe (~1 s) so the dirty map definitely
    // includes the post-explosion tiles.
    await sleep(1100);

    // Count brick tiles that turned into EMPTY/RUBBLE.
    let bricksGone = 0;
    for (let i = 0; i < MAP_W * MAP_H; i++) {
      if (tilesBefore[i] === TILE_KIND.BRICK && c0.gs.tiles[i] !== TILE_KIND.BRICK) {
        bricksGone++;
      }
    }
    if (bricksGone < 1) {
      throw new Error(`expected at least 1 brick destroyed, got ${bricksGone}`);
    }
  } finally {
    c0.close();
    c1.close();
    srv.kill();
  }
}
