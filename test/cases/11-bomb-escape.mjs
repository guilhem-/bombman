// Test: a player drops a bomb at spawn and successfully escapes the blast.
//
// SPEC checks:
//   - bomb fuse (3 s) gives enough time to walk out of a power-2 blast.
//   - the placer can step OFF the bomb tile after placing (the bomb is
//     special-cased as walkable for the player currently standing on it).
//   - at EXPLOSION time the player is ≥ 2 tiles from the bomb's tile AND
//     actually out of blast range (off-cross OR > power on the cross).
//   - the player survives the round (no EVT_KILL targeting them).
//
// Map is pinned via seed=34 — checked offline to keep (3,1)..(6,1) empty
// in the actual PLAYING-phase layout (start_new_round rerolls the map
// with seed + round*7919, so the lobby map ≠ the play map).

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, readyAndStartMatch, sleep, EVT } from '../lib/client.mjs';
import { MAP_W, TILE_KIND, PF_ALIVE } from '../../src/shared/state.js';

const BIT_RIGHT = 1 << 3;
const BIT_BOMB  = 1 << 4;

export async function run() {
  const PORT = 8101;
  const srv = await startServer({ port: PORT, mode: 0, seed: 34 });
  const c0 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'escapee' });
  // Lobby gate needs ≥ 2 active slots — quiet second client at the opposite
  // corner. Power=1 bomb at (1,1) can't reach them at (13,11).
  const c1 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'quiet' });

  let bombTx = -1, bombTy = -1, bombPlaced = false;
  let blastTx = -1, blastTy = -1;
  let killedMe = false;

  c0.onDecoded('event', (e) => {
    if (e.kind === EVT.BOMB_PLACED) {
      if (e.ownerId === 0) { bombTx = e.tx; bombTy = e.ty; bombPlaced = true; }
    } else if (e.kind === EVT.EXPLOSION) {
      // Match c0's own bomb position so a stray bomb elsewhere doesn't
      // poison the test.
      if (blastTx < 0 && e.tx === bombTx && e.ty === bombTy) {
        blastTx = e.tx; blastTy = e.ty;
      }
    } else if (e.kind === EVT.KILL) {
      if (e.victimId === 0) killedMe = true;
    }
  });

  try {
    await Promise.all([c0.connect(), c1.connect()]);
    const wp0 = awaitWelcome(c0, 1500);
    const wp1 = awaitWelcome(c1, 1500);
    c0.sendHello('escapee', 0, 0);
    c1.sendHello('quiet',   1, 0);
    await Promise.all([wp0, wp1]);
    await readyAndStartMatch([c0, c1], 6000);
    await sleep(200);

    // Sanity-check the pinned map: tiles (3,1)..(6,1) must be EMPTY so the
    // east-walk path actually works. Bail loudly if the seed contract ever
    // breaks (a regression in game_init's brick layout).
    const at = (x, y) => c0.gs.tiles[y * MAP_W + x];
    if (at(3, 1) !== TILE_KIND.EMPTY || at(4, 1) !== TILE_KIND.EMPTY
        || at(5, 1) !== TILE_KIND.EMPTY) {
      throw new Error(`map seed contract broken: (3,1)=${at(3,1)} (4,1)=${at(4,1)} (5,1)=${at(5,1)}`);
    }

    // Drop a bomb at spawn (1,1).
    c0.sendInput(BIT_BOMB);
    await sleep(60);
    c0.sendInput(0);
    await sleep(60);

    const placedDeadline = Date.now() + 1000;
    while (Date.now() < placedDeadline && !bombPlaced) await sleep(30);
    if (!bombPlaced) throw new Error('no BOMB_PLACED event received');
    if (bombTx !== 1 || bombTy !== 1) {
      throw new Error(`bomb landed at (${bombTx},${bombTy}), expected (1,1)`);
    }

    // Walk east. Speed=2 sub-units/tick → 1 tile every 8 ticks ≈ 267 ms.
    // Need to clear (3,1) and reach ≥ (4,1) to be out of a power-2 blast
    // (bomb at 1,1 reaches +2 east = tile 3,1). 1.4 s of east input puts us
    // at ≥ tile 5, comfortably past the blast.
    c0.sendInput(BIT_RIGHT);
    await sleep(1400);
    c0.sendInput(0);

    // Wait for the explosion.
    const blastDeadline = Date.now() + 2500;
    while (Date.now() < blastDeadline && blastTx < 0) await sleep(50);
    if (blastTx < 0) throw new Error('no EXPLOSION event received');

    // Read player tile right after the explosion event.
    await sleep(80);
    const me = c0.gs.players.find(p => p.id === 0);
    if (!me) throw new Error('player 0 vanished from STATE');
    const myTx = Math.floor(me.x);
    const myTy = Math.floor(me.y);

    const dxAbs = Math.abs(myTx - blastTx);
    const dyAbs = Math.abs(myTy - blastTy);
    const manhattan = dxAbs + dyAbs;

    if (manhattan < 2) {
      throw new Error(`player at (${myTx},${myTy}) only ${manhattan} cells from bomb (${blastTx},${blastTy})`);
    }

    // Genuinely out of blast: off the cardinal cross, OR > power(=1) along
    // it. Starting power is 1 per SPEC §2 (small bomb until a FIRE pickup).
    const onCross = (myTx === blastTx) || (myTy === blastTy);
    const onCrossDist = (myTx === blastTx) ? dyAbs : dxAbs;
    if (onCross && onCrossDist <= 1) {
      throw new Error(`player on cross within blast: dist=${onCrossDist} (need >1)`);
    }

    if (killedMe) {
      throw new Error(`player got killed despite being ${manhattan} cells away`);
    }
    if (!(me.flags & PF_ALIVE)) {
      throw new Error(`player flags say not alive (flags=${me.flags})`);
    }
  } finally {
    c0.close();
    c1.close();
    srv.kill();
  }
}
