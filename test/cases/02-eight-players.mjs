// Test: 8 concurrent clients, distinct player ids 0..7, server stays up.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, sleep } from '../lib/client.mjs';

export async function run() {
  const PORT = 8092;
  const srv = await startServer({ port: PORT, mode: 0 });
  const clients = [];
  try {
    // Connect all 8 in parallel.
    for (let i = 0; i < 8; i++) {
      const c = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: `c${i}` });
      clients.push(c);
    }
    await Promise.all(clients.map((c) => c.connect()));

    // Send HELLO from each, with unique names and colors.
    const welcomes = await Promise.all(clients.map((c, i) => {
      const p = awaitWelcome(c, 1000);
      c.sendHello(`p${i}`, i & 7, 0);
      return p;
    }));

    const ids = welcomes.map((w) => w.playerId).sort((a, b) => a - b);
    for (let i = 0; i < 8; i++) {
      if (ids[i] !== i) throw new Error(`playerId roster expected 0..7, got ${ids.join(',')}`);
    }

    // Wait for ~3 ticks so a STATE actually flows; assert no socket got closed.
    await sleep(150);
    if (srv.proc.exitCode !== null) throw new Error('server crashed during 8-player join');

    // Quick sanity: each client should have at least one STATE.
    const states = clients.map((c) => c.stats.stateCount);
    const minStates = Math.min(...states);
    if (minStates < 1) throw new Error(`at least one client got 0 STATEs (counts=${states.join(',')})`);

    // And each STATE should describe 8 players in roster.
    const ros = clients[0].gs.players.length;
    if (ros !== 8) throw new Error(`STATE roster expected 8, got ${ros}`);
  } finally {
    for (const c of clients) c.close();
    srv.kill();
  }
}
