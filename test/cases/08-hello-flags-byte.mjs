// Test: the C server must tolerate the trailing `flags` byte that the JS
// lobby appends to HELLO. Concretely: HELLO with bit 0 set (Practice vs AI)
// must NOT close the socket and must produce a normal WELCOME.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome } from '../lib/client.mjs';

const FLAG_PRACTICE_VS_AI = 1 << 0;

export async function run() {
  const PORT = 8098;
  const srv = await startServer({ port: PORT, mode: 0 });
  const c0 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'flags' });
  let closed = false;
  c0.onDecoded('close', () => { closed = true; });
  try {
    await c0.connect();
    // Trailing flags byte present — the legacy server should ignore it
    // (it computes only the minimum required length).
    const wp = awaitWelcome(c0, 750);
    c0.sendHello('alice', 0, 0, FLAG_PRACTICE_VS_AI);
    let w;
    try {
      w = await wp;
    } catch (e) {
      throw new Error(`server did not WELCOME after HELLO+flags byte: ${e.message}. The C proto_parse_hello probably rejected the extra trailing byte — patch it to allow len >= 2 + nameLen + 2.`);
    }
    if (closed) throw new Error('server closed the socket after HELLO+flags byte');
    if (w.playerId !== 0) throw new Error(`unexpected playerId ${w.playerId}`);
  } finally {
    c0.close();
    srv.kill();
  }
}
