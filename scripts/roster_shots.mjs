// One chromium, four screenshots: lobby pre-join, lobby + bots, ready+roster, match.
import { WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

const url = 'http://localhost:5173/?p=1';
mkdirSync('/tmp/shots', { recursive: true });

const child = spawn('chromium', [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  '--remote-debugging-port=9223', '--window-size=400,820',
  '--user-data-dir=/tmp/cdp-roster-' + Date.now(),
  'about:blank',
], { stdio: 'pipe' });

async function getTabWs() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch('http://localhost:9223/json/list');
      const list = await r.json();
      const tab = list.find((t) => t.type === 'page');
      if (tab) return tab.webSocketDebuggerUrl;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('chromium CDP not reachable');
}

const wsUrl = await getTabWs();
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.on('open', r));

let nextId = 1;
const pending = new Map();
ws.on('message', (m) => {
  const o = JSON.parse(m);
  if (o.id && pending.has(o.id)) {
    const { resolve, reject } = pending.get(o.id);
    pending.delete(o.id);
    if (o.error) reject(new Error(o.error.message));
    else resolve(o.result);
  }
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(out) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(r.data, 'base64'));
  console.log('wrote', out, Buffer.from(r.data, 'base64').length, 'bytes');
}
async function evalJs(expression) {
  return await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
}

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url });
await sleep(2500);
await evalJs(`(function(){
  const w = document.querySelector('.welcome-wrap');
  if (w) w.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
})();`);
await sleep(900);

// Type a name so HELLO uses it later.
await evalJs(`(function(){
  const i = document.querySelector('.lobby-card input[type="text"]');
  if (i) { i.value = 'ALICE'; i.dispatchEvent(new Event('input',{bubbles:true})); }
})();`);
await sleep(200);

// (1) Pre-add-bot lobby view.
await shot('/tmp/shots/roster_lobby.png');

// Click ADD BOT a few times before joining. The server processes LOBBY_CMD
// frames over the already-open WebSocket and broadcasts LOBBY_ROSTER.
await evalJs(`document.querySelector('.bot-add')?.click();`);
await sleep(400);
await evalJs(`document.querySelector('.bot-add')?.click();`);
await sleep(400);
await evalJs(`document.querySelector('.bot-add')?.click();`);
await sleep(700);

// (2) Lobby after ADD BOT — should show 3 bot rows with × buttons.
await shot('/tmp/shots/roster_postaddbot.png');

// JOIN to transition to ready card. The roster should show all 4 entries.
await evalJs(`document.querySelector('.lobby-join').click();`);
await sleep(1400);

// (3) Ready view — name + waiting + roster of 4.
await shot('/tmp/shots/roster_ready_view.png');

// Click READY to start countdown, then take a match shot.
await evalJs(`document.querySelector('.ready-btn')?.click();`);
await sleep(5500);

await shot('/tmp/shots/roster_match.png');

ws.close();
child.kill('SIGTERM');
process.exit(0);
