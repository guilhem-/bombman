// Test: single client handshake.
//
// Boot the server, open one WS, send HELLO, receive WELCOME within 500 ms.
// Sanity-check the WELCOME fields against the canonical constants.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome } from '../lib/client.mjs';

export async function run() {
  const PORT = 8091;
  const srv = await startServer({ port: PORT, mode: 0 });
  try {
    const c = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'c0' });
    await c.connect();
    c.sendHello('alice', 0, 0);
    const w = await awaitWelcome(c, 500);

    if (w.playerId !== 0) throw new Error(`playerId expected 0, got ${w.playerId}`);
    if (w.tickHz !== 30) throw new Error(`tickHz expected 30, got ${w.tickHz}`);
    if (w.mapW !== 15) throw new Error(`mapW expected 15, got ${w.mapW}`);
    if (w.mapH !== 13) throw new Error(`mapH expected 13, got ${w.mapH}`);

    c.close();
  } finally {
    srv.kill();
  }
}
