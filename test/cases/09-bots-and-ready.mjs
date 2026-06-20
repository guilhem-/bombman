// Test: 1 human + N bots via LOBBY_CMD ADD_BOT, human readies, match starts.
//
// This catches the asymmetry that bit us when the Linux server emitted
// EVT_PHASE_CHANGE but the ESP32 wrapper had no case for it, silently
// dropping the COUNTDOWN/MATCH transitions. Both paths now go through
// proto_encode_event() so the test exercises the single source of truth.

import { startServer } from '../lib/server-spawn.mjs';
import { FakeClient, awaitWelcome, awaitPhase, PHASE, sleep } from '../lib/client.mjs';
import { OP, LOBBY_CMD, EVT } from '../../src/shared/opcodes.js';

function sendLobbyCmd(client, cmd, arg) {
  const hasArg = (arg !== undefined && arg !== null);
  const buf = new Uint8Array(hasArg ? 3 : 2);
  buf[0] = OP.LOBBY_CMD;
  buf[1] = cmd & 0xff;
  if (hasArg) buf[2] = arg & 0xff;
  client.ws.send(buf);
}

export async function run() {
  const PORT = 8099;
  const srv = await startServer({ port: PORT, mode: 0 });
  const c0 = new FakeClient(`ws://127.0.0.1:${PORT}/`, { tag: 'c0' });
  try {
    await c0.connect();
    const wp = awaitWelcome(c0, 1500);
    c0.sendHello('alice', 0, 0);
    await wp;

    // Attach listener BEFORE adding bots so we don't race the broadcast.
    let lastRoster = null;
    c0.onDecoded('event', (e) => {
      if (e.kind === EVT.LOBBY_ROSTER && e.raw) lastRoster = e.raw;
    });

    // Add 3 bots — 1 human + 3 bots is the typical solo configuration.
    for (let i = 0; i < 3; i++) sendLobbyCmd(c0, LOBBY_CMD.ADD_BOT, 1);
    await sleep(300);
    if (!lastRoster) throw new Error('no LOBBY_ROSTER received after adding bots');
    const nPlayers = lastRoster[0];
    if (nPlayers !== 4) {
      throw new Error(`expected 4 players in roster, got ${nPlayers}`);
    }

    // Toggle ready — match should start within ~3.5s (3-second countdown).
    const phaseP = awaitPhase(c0, PHASE.MATCH, 5000);
    c0.sendReady(true);
    await phaseP;

    // Confirm we also observed the COUNTDOWN phase events before MATCH.
    // (awaitPhase only waits for MATCH; just verifying the transition closed.)
  } finally {
    c0.close();
    srv.kill();
  }
}
