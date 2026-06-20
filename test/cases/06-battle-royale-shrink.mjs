// Test: battle royale mode boots and doesn't crash.
//
// We can't fast-forward server wall-clock, and the shrink ring is a
// long-horizon mechanic. This is the lightweight variant agreed in the
// spec: confirm BR-mode server accepts 4 clients, ticks for a few seconds,
// and stays alive. STATE counts must grow; no socket closes.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, sleep } from '../lib/client.mjs';

export async function run() {
  const PORT = 8096;
  const srv = await startServer({ port: PORT, mode: 1 /* BR */ });
  const clients = [];
  try {
    for (let i = 0; i < 4; i++) {
      const c = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: `br${i}` });
      clients.push(c);
    }
    await Promise.all(clients.map((c) => c.connect()));
    await Promise.all(clients.map((c, i) => {
      const p = awaitWelcome(c, 1000);
      c.sendHello(`br${i}`, i & 7, 1);
      return p;
    }));

    // Run for 10 s real-time. The shrink ring kicks in much later (~tick
    // 1800), so we only assert no crash and steady STATE flow.
    const start = Date.now();
    while (Date.now() - start < 10_000) {
      if (srv.proc.exitCode !== null) {
        throw new Error(`server exited during BR mode (code=${srv.proc.exitCode})`);
      }
      await sleep(500);
    }

    // Each client should have received ~300 STATEs (10 s * 30 Hz). Be
    // lenient: at least 200.
    for (const c of clients) {
      if (c.stats.stateCount < 200) {
        throw new Error(`${c.tag}: only ${c.stats.stateCount} STATEs in 10 s`);
      }
    }
  } finally {
    for (const c of clients) c.close();
    srv.kill();
  }
}
