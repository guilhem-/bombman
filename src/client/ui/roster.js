// Shared LOBBY_ROSTER decoder + renderer used by both lobby.js and ready.js
// so the player sees the SAME list of "who's in the room, who's ready" on
// both screens.
//
// Wire payload (op=0x05 EVENT, kind=8 LOBBY_ROSTER) — `payload` here is the
// slice AFTER the leading `op` byte (i.e. starts at kind=8):
//   [u8 kind=8][u8 nPlayers]
//   repeated nPlayers times:
//     [u8 pid][u8 nameLen][nameLen UTF-8][u8 color][u8 flags]
// flags bit 0 = ready, bit 1 = is_bot, bits 2..3 = bot difficulty (0/1/2).

import { OP, LOBBY_CMD } from '../../shared/opcodes.js';

const COLORS = [
  '#e74c3c', '#3498db', '#2ecc71', '#f1c40f',
  '#9b59b6', '#1abc9c', '#e67e22', '#ecf0f1',
];

// Indexed by bot_diff_pref. 0..3 are fixed tiers; 4 = "random per round"
// (server re-resolves each round). Must agree with server-c/src/bot.c.
const DIFF_LABEL = ['stupid', 'avg', 'expert', 'elite', 'random'];

export function parseLobbyRoster(payload) {
  // The caller already stripped the EVENT op byte; payload[0] == kind.
  if (!payload || payload.length < 2) return null;
  const n = payload[1];
  const out = [];
  let p = 2;
  for (let i = 0; i < n && p + 4 <= payload.length; i++) {
    const pid = payload[p++];
    const nameLen = payload[p++];
    if (p + nameLen + 2 > payload.length) break;
    const name = new TextDecoder().decode(payload.slice(p, p + nameLen));
    p += nameLen;
    const color = payload[p++];
    const flags = payload[p++];
    out.push({
      pid, name, color,
      ready: (flags & 0x01) !== 0,
      isBot: (flags & 0x02) !== 0,
      // Pref now needs 3 bits since Elite landed (0..4 valid). Server packs
      // into bits 2..4 of the flags byte — see proto_event_lobby_roster.
      botDiff: (flags >> 2) & 0x07,
    });
  }
  return out;
}

// Emit a single OP_LOBBY_CMD frame via the socket wrapper.
export function sendLobbyCmd(sock, cmd, arg) {
  const hasArg = (arg !== undefined && arg !== null);
  const buf = new Uint8Array(hasArg ? 2 : 1);
  buf[0] = cmd & 0xff;
  if (hasArg) buf[1] = arg & 0xff;
  sock.emit(OP.LOBBY_CMD, buf);
}

// Render a roster list into `host`. `myPid` may be -1 (lobby pre-WELCOME).
// Bot rows include a small × button that emits REMOVE_BOT. Returns nothing.
export function renderRoster(host, roster, myPid, sock) {
  host.innerHTML = '';
  if (!roster || roster.length === 0) {
    host.classList.add('roster-empty');
    host.textContent = 'Waiting for room...';
    return;
  }
  host.classList.remove('roster-empty');
  for (const r of roster) {
    const row = document.createElement('div');
    row.className = 'roster-row';
    if (r.ready) row.classList.add('roster-ready');

    const dot = document.createElement('span');
    dot.className = r.isBot ? 'roster-dot roster-dot-bot' : 'roster-dot';
    dot.style.background = COLORS[r.color & 7];
    row.appendChild(dot);

    const name = document.createElement('span');
    name.className = 'roster-name';
    const safe = (r.name || `P${r.pid + 1}`).replace(/[<&>]/g, '');
    const tag = r.isBot ? ` <em class="roster-tag">${DIFF_LABEL[r.botDiff] || 'bot'}</em>` : '';
    const me  = (r.pid === myPid) ? ' <em class="roster-tag">(you)</em>' : '';
    name.innerHTML = `${safe}${tag}${me}`;
    row.appendChild(name);

    const status = document.createElement('span');
    status.className = 'roster-status';
    status.textContent = r.ready ? '✓ ready' : '⏳ waiting';
    row.appendChild(status);

    if (r.isBot && sock) {
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'roster-x';
      x.title = 'Remove bot';
      x.textContent = '×';
      x.addEventListener('click', () => {
        sendLobbyCmd(sock, LOBBY_CMD.REMOVE_BOT, r.pid);
      });
      row.appendChild(x);
    }
    host.appendChild(row);
  }
}
