import { WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const url = process.argv[2];
const out = process.argv[3];
const flow = process.argv[4] || 'lobby';

const child = spawn('chromium', [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  '--remote-debugging-port=9222', '--window-size=400,820',
  '--user-data-dir=/tmp/cdp-prof-' + Date.now(),
  'about:blank',
], { stdio: 'pipe' });

async function getTabWs() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch('http://localhost:9222/json/version');
      const j = await r.json();
      const list = await (await fetch('http://localhost:9222/json/list')).json();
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

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url });
// Wait DOM ready then for the lobby.
await sleep(2500);
// Dismiss welcome by dispatching pointerdown.
await send('Runtime.evaluate', { expression: `
  (function(){
    const w = document.querySelector('.welcome-wrap');
    if (w) w.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  })();
` });
await sleep(800);

if (flow === 'match') {
  // Click PLAY VS BOTS, then READY.
  await send('Runtime.evaluate', { expression: `document.querySelector('.lobby-solo')?.click();` });
  await sleep(1800);
  await send('Runtime.evaluate', { expression: `document.querySelector('.ready-btn')?.click();` });
  await sleep(8000);
}

const r = await send('Runtime.evaluate', { expression: 'typeof window.bombmanLowFx + "=" + window.bombmanLowFx', returnByValue: true });
console.log('bombmanLowFx:', r.result.value);

const shot = await send('Page.captureScreenshot', { format: 'png' });
writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('wrote', out, Buffer.from(shot.data, 'base64').length, 'bytes');

ws.close();
child.kill('SIGTERM');
