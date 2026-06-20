// Test: classic mode round resolves with multiple bots.
//
// Idle human + bots. Average bots (level 1) target bricks first, build up
// FIRE pickups, and then become deadly to each other. Hard bots with the
// new power=1 start often whiff their 1-tile blasts on each other for a
// long time before someone gets lucky. We use medium difficulty here to
// keep the test reliable.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, readyAndStartMatch, sleep, EVT } from '../lib/client.mjs';

export async function run() {
  const PORT = 8095;
  const srv = await startServer({ port: PORT, mode: 0, bots: 3, difficulty: 1 });
  const c0 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'idle' });
  let roundEnded = false;
  let winnerId = -1;
  c0.onDecoded('event', (e) => {
    if (e.kind === EVT.ROUND_END) {
      roundEnded = true;
      winnerId = e.winnerId;
    }
  });
  try {
    await c0.connect();
    const wp = awaitWelcome(c0, 1000);
    c0.sendHello('idle', 7, 0);
    await wp;
    // Ready gate: the human is the only "real" non-bot ready-blocker (bots
    // are seeded ready=1). Toggle ready, wait for MATCH.
    await readyAndStartMatch([c0], 6000);
    // Send INPUT 0 once so the server has us on record as still.
    c0.sendInput(0);

    // 115 s budget — power=1 starting fire + 3-second fuse means rounds
    // run longer because bots need to pick up FIRE to actually threaten
    // each other across walls.
    const BUDGET_MS = 115_000;
    const deadline = Date.now() + BUDGET_MS;
    while (Date.now() < deadline && !roundEnded) {
      await sleep(250);
    }
    if (!roundEnded) {
      throw new Error(`ROUND_END never fired within ${BUDGET_MS/1000} s with 3 medium bots`);
    }
    // The protocol carries only winnerId per event; the test contract asks
    // that a winner exists (>= 0). Bots are valid winners.
    if (winnerId < 0 || winnerId > 7) {
      throw new Error(`ROUND_END winnerId out of range: ${winnerId}`);
    }
  } finally {
    c0.close();
    srv.kill();
  }
}
