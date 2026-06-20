// Test: edge-triggered INPUT moves the player, stops on bits=0.
//
// 2 clients, both HELLO. Player 0 spawns at tile (1,1) — its left and up
// neighbours are border walls, so we use RIGHT (the spec asks for "left"
// but spawn 0 is wedged in the NW corner and the protocol's intent is
// "any movement direction moves the player"). After ~30 ticks x should
// have INCREASED. Then INPUT bits=0; x should stabilise.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, readyAndStartMatch, sleep } from '../lib/client.mjs';

const BIT_RIGHT = 1 << 3;

export async function run() {
  const PORT = 8093;
  const srv = await startServer({ port: PORT, mode: 0 });
  const c0 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'c0' });
  const c1 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'c1' });
  try {
    await Promise.all([c0.connect(), c1.connect()]);
    const w0p = awaitWelcome(c0, 1000);
    const w1p = awaitWelcome(c1, 1000);
    c0.sendHello('alice', 0, 0);
    c1.sendHello('bob', 1, 0);
    const [w0] = await Promise.all([w0p, w1p]);

    // Ready-gate: server stays in PHASE_LOBBY (no movement, no bombs) until
    // every human is ready. Toggle ready on both, wait for MATCH (3-s
    // countdown + transition tick).
    await readyAndStartMatch([c0, c1], 6000);

    // Need at least one STATE so we know where c0 starts.
    await sleep(100);
    const me = () => c0.gs.players.find((p) => p.id === w0.playerId);

    // Wait for c0's player to appear in STATE.
    let start = null;
    for (let i = 0; i < 30 && !start; i++) {
      await sleep(50);
      start = me();
    }
    if (!start) throw new Error('client 0 never showed up in STATE');
    const x0 = start.x;

    // Press right (open direction from spawn (1,1)).
    c0.sendInput(BIT_RIGHT);
    // sendInput with same bits should be a no-op — verify the edge-trigger.
    const sent = c0.sendInput(BIT_RIGHT);
    if (sent) throw new Error('sendInput failed to suppress duplicate bits');

    // Wait ~1 second (30 ticks).
    await sleep(1050);
    const moved = me();
    if (!moved) throw new Error('c0 disappeared from STATE while moving');
    if (!(moved.x > x0)) {
      throw new Error(`x did not increase after pressing right: x0=${x0} x1=${moved.x}`);
    }

    // Release.
    c0.sendInput(0);
    await sleep(200); // let it actually stop
    const settledX = me().x;
    await sleep(500);
    const finalX = me().x;
    if (Math.abs(finalX - settledX) > 0.05) {
      throw new Error(`x kept moving after release: settled=${settledX} final=${finalX}`);
    }
  } finally {
    c0.close(); c1.close();
    srv.kill();
  }
}
