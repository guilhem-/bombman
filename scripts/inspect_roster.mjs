// Connect to bombman ws, send 3 ADD_BOT, dump LOBBY_ROSTER bytes.
import WebSocket from 'ws';

const ws = new WebSocket('ws://localhost:8080/ws');
ws.on('open', () => {
  console.log('open');
  // ADD_BOT level=1
  ws.send(new Uint8Array([0x09, 0x01, 0x01]));
  setTimeout(() => ws.send(new Uint8Array([0x09, 0x01, 0x01])), 100);
  setTimeout(() => ws.send(new Uint8Array([0x09, 0x01, 0x01])), 200);
  setTimeout(() => ws.close(), 600);
});
ws.on('message', (data) => {
  const b = new Uint8Array(data);
  if (b[0] === 0x05 && b[1] === 8) {
    console.log('LOBBY_ROSTER', Array.from(b).map(x => x.toString(16).padStart(2,'0')).join(' '));
    // decode
    const n = b[2];
    let p = 3;
    for (let i = 0; i < n; i++) {
      const pid = b[p++];
      const nl = b[p++];
      const name = new TextDecoder().decode(b.slice(p, p + nl));
      p += nl;
      const color = b[p++];
      const flags = b[p++];
      console.log(`  pid=${pid} name="${name}" nl=${nl} color=${color} flags=${flags.toString(16)}`);
    }
  }
});
ws.on('close', () => process.exit(0));
