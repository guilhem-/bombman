// Test: 4 clients hammering INPUT changes at 10 Hz for 35 s real-time.
//
// Asserts:
//   - client 0 receives ≥ 900 STATEs
//   - no socket closes mid-run
//   - average STATE size stays under 400 bytes
//
// Prints throughput stats to stdout.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, sleep } from '../lib/client.mjs';

const DIRECTIONS = [1 << 0, 1 << 1, 1 << 2, 1 << 3]; // up,down,left,right

export async function run() {
  const PORT = 8097;
  const srv = await startServer({ port: PORT, mode: 0 });
  const clients = [];
  let anyClosed = false;
  try {
    for (let i = 0; i < 4; i++) {
      const c = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: `l${i}` });
      c.onDecoded('close', () => { anyClosed = true; });
      clients.push(c);
    }
    await Promise.all(clients.map((c) => c.connect()));
    await Promise.all(clients.map((c, i) => {
      const p = awaitWelcome(c, 1000);
      c.sendHello(`l${i}`, i & 7, 0);
      return p;
    }));

    // Reset stats after handshake so we measure only the load window.
    for (const c of clients) {
      c.stats.stateCount = 0;
      c.stats.stateBytesTotal = 0;
    }

    const start = Date.now();
    const DURATION_MS = 35_000;

    // Drive each client: alternate direction every ~100 ms.
    const drive = async (c, baseOffset) => {
      let k = baseOffset;
      while (Date.now() - start < DURATION_MS) {
        c.sendInput(DIRECTIONS[k++ & 3]);
        await sleep(100);
      }
      c.sendInput(0);
    };
    await Promise.all(clients.map((c, i) => drive(c, i)));

    if (anyClosed) throw new Error('a client socket closed during the load test');

    const c0 = clients[0];
    if (c0.stats.stateCount < 900) {
      throw new Error(`c0 received ${c0.stats.stateCount} STATEs, expected >= 900`);
    }
    const avgSize = c0.stats.stateBytesTotal / Math.max(1, c0.stats.stateCount);
    if (avgSize >= 400) {
      throw new Error(`avg STATE size = ${avgSize.toFixed(1)} B (limit 400)`);
    }

    const elapsedS = (Date.now() - start) / 1000;
    const totalBytes = clients.reduce((a, c) => a + c.stats.stateBytesTotal, 0);
    const stateHz = c0.stats.stateCount / elapsedS;
    // eslint-disable-next-line no-console
    console.log(`    [load] c0 STATEs=${c0.stats.stateCount} (${stateHz.toFixed(1)} Hz) avg=${avgSize.toFixed(0)}B aggregate=${(totalBytes / 1024).toFixed(1)} KB`);
  } finally {
    for (const c of clients) c.close();
    srv.kill();
  }
}
