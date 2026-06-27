// socket.io-shaped client over a RAW WebSocket.
// Wire format: byte 0 = opcode (uint8), bytes 1..N = payload (raw).
// We expose .emit(opcode, ...bytes) and .on(opcode, cb) so call sites read
// like socket.io, but no socket.io is on the wire or in the bundle.
//
// Reconnect: on every reconnected open we re-emit the cached HELLO so the
// server can rebind the session to the same player slot (name + color +
// mode + flags). The cache lives in localStorage so a hard refresh while
// disconnected still hits the same slot. A "Reconnected" toast is dispatched
// via the synthetic '__reconnected__' event for the UI layer to pick up.

const HELLO_CACHE_KEY = 'bombman.hello.v1';

export class Sock {
  constructor() {
    this.ws = null;
    this.url = null;
    this.handlers = new Map(); // opcode -> Set<fn>
    this.backoff = 250; // ms, doubles on each failure, capped at 4000.
    this.maxBackoff = 4000;
    this.queue = []; // frames buffered while disconnected
    this.connected = false;
    this._reconnectTimer = null;
    this._hadFirstOpen = false; // first open is "connect", later opens are "reconnect"
    // Last-payload cache so late-mounting UI (lobby renders after a ~1.5s
    // welcome splash) can read state that arrived before its handlers were
    // registered. Keyed by `${op}` for plain ops and `evt:${kind}` for EVENT
    // frames. Without this the server-pushed LOBBY_ROSTER on WS handshake
    // would be silently dropped before showLobby() mounts.
    this.lastPayload = new Map();
  }

  // Returns the most recent payload seen for an opcode (Uint8Array slice
  // AFTER the leading op byte), or null. For EVENT frames pass an `evtKind`
  // to get the last payload for that specific kind.
  getLast(opcode, evtKind = null) {
    const key = evtKind == null ? `op:${opcode}` : `evt:${evtKind}`;
    return this.lastPayload.get(key) || null;
  }

  connect(url) {
    this.url = url;
    this._open();
  }

  _open() {
    try {
      this.ws = new WebSocket(this.url);
    } catch (e) {
      console.warn('[sock] ctor failed', e);
      this._scheduleReconnect();
      return;
    }
    this.ws.binaryType = 'arraybuffer';

    this.ws.addEventListener('open', () => {
      this.connected = true;
      this.backoff = 250;
      // If we already connected once, this is a reconnect: re-send HELLO
      // from the cached identity so the server can rebind us.
      const cached = this._readHelloCache();
      const wasReconnect = this._hadFirstOpen;
      if (wasReconnect && cached) {
        this._sendHelloFromCache(cached);
        this._dispatchLocal('__reconnected__');
      }
      this._hadFirstOpen = true;
      // Flush queued frames after HELLO so order is sensible.
      while (this.queue.length) this.ws.send(this.queue.shift());
      this._dispatchLocal('__open__');
    });

    this.ws.addEventListener('message', (ev) => {
      const data = ev.data;
      if (!(data instanceof ArrayBuffer)) {
        // text frame: try opcode 0 dispatch with string payload.
        this._dispatch(0, data);
        return;
      }
      const view = new Uint8Array(data);
      if (view.length < 1) return;
      const op = view[0];
      const payload = view.subarray(1);
      // Cache so getLast() can serve UI that mounts after the frame arrived.
      // Copy to a fresh Uint8Array — `subarray` is a view onto the WS
      // buffer which gets reused on the next message. OP_EVENT = 5 is also
      // keyed by event-kind so getLast(OP.EVENT, EVT.LOBBY_ROSTER) works.
      const copy = new Uint8Array(payload);
      this.lastPayload.set(`op:${op}`, copy);
      if (op === 5 && payload.length >= 1) {
        this.lastPayload.set(`evt:${payload[0]}`, copy);
      }
      this._dispatch(op, payload);
    });

    this.ws.addEventListener('close', () => {
      this.connected = false;
      this._dispatchLocal('__close__');
      this._scheduleReconnect();
    });

    this.ws.addEventListener('error', () => {
      // 'close' will follow; reconnect is handled there.
    });
  }

  _scheduleReconnect() {
    if (this._reconnectTimer) return;
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.maxBackoff);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._open();
    }, delay);
  }

  // emit(opcode, ...bytes) — bytes can be numbers, ArrayBuffer, Uint8Array, or string (utf-8).
  emit(opcode, ...parts) {
    const frame = this._encode(opcode, parts);
    if (this.connected && this.ws && this.ws.readyState === 1) {
      this.ws.send(frame);
    } else {
      this.queue.push(frame);
    }
  }

  _encode(opcode, parts) {
    // Compute total length.
    let total = 1;
    const norm = [];
    for (const p of parts) {
      if (p == null) continue;
      if (typeof p === 'number') {
        norm.push(new Uint8Array([p & 0xff]));
        total += 1;
      } else if (typeof p === 'string') {
        const enc = new TextEncoder().encode(p);
        norm.push(enc);
        total += enc.length;
      } else if (p instanceof Uint8Array) {
        norm.push(p);
        total += p.length;
      } else if (p instanceof ArrayBuffer) {
        const u = new Uint8Array(p);
        norm.push(u);
        total += u.length;
      } else if (Array.isArray(p)) {
        const u = new Uint8Array(p);
        norm.push(u);
        total += u.length;
      }
    }
    const buf = new Uint8Array(total);
    buf[0] = opcode & 0xff;
    let off = 1;
    for (const u of norm) {
      buf.set(u, off);
      off += u.length;
    }
    return buf.buffer;
  }

  on(opcode, cb) {
    let set = this.handlers.get(opcode);
    if (!set) {
      set = new Set();
      this.handlers.set(opcode, set);
    }
    set.add(cb);
    return () => set.delete(cb);
  }

  off(opcode, cb) {
    const set = this.handlers.get(opcode);
    if (set) set.delete(cb);
  }

  _dispatch(op, payload) {
    const set = this.handlers.get(op);
    if (!set) return;
    for (const fn of set) {
      try { fn(payload); } catch (e) { console.error('[sock] handler', e); }
    }
  }

  _dispatchLocal(tag) {
    const set = this.handlers.get(tag);
    if (!set) return;
    for (const fn of set) {
      try { fn(); } catch (e) { console.error('[sock] handler', e); }
    }
  }

  // -- HELLO cache for reconnect ------------------------------------------
  // Callers (the lobby) invoke this whenever they send a HELLO so we can
  // reproduce it on reconnect without needing the lobby to still be mounted.
  cacheHello({ name, color, mode, flags = 0 }) {
    const payload = { name: String(name || ''), color: color & 7, mode: mode & 3, flags: flags & 0xff };
    try { localStorage.setItem(HELLO_CACHE_KEY, JSON.stringify(payload)); } catch (_) {}
  }

  clearHelloCache() {
    try { localStorage.removeItem(HELLO_CACHE_KEY); } catch (_) {}
  }

  _readHelloCache() {
    try {
      const raw = localStorage.getItem(HELLO_CACHE_KEY);
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (typeof o !== 'object' || !o) return null;
      return {
        name: String(o.name || ''),
        color: (o.color | 0) & 7,
        mode: (o.mode | 0) & 3,
        flags: (o.flags | 0) & 0xff,
      };
    } catch (_) { return null; }
  }

  // Build the HELLO frame ourselves rather than going through `emit` to keep
  // exact control over the byte layout (matches lobby.js):
  //   [u8 nameLen][bytes][u8 color][u8 mode][u8 flags]
  // The trailing flags byte is a protocol extension proposed for HELLO; the
  // server may ignore it (legacy reads only 2 trailing bytes), which is safe.
  _sendHelloFromCache(c) {
    const enc = new TextEncoder().encode(c.name.slice(0, 12));
    if (enc.length > 12) return;
    const buf = new Uint8Array(1 + enc.length + 3);
    buf[0] = enc.length;
    buf.set(enc, 1);
    buf[1 + enc.length] = c.color & 7;
    buf[1 + enc.length + 1] = c.mode & 3;
    buf[1 + enc.length + 2] = c.flags & 0xff;
    // 1 == OP.HELLO; avoid importing opcodes here to keep this file dep-free.
    const frame = new Uint8Array(buf.length + 1);
    frame[0] = 1;
    frame.set(buf, 1);
    if (this.ws && this.ws.readyState === 1) this.ws.send(frame.buffer);
    else this.queue.push(frame.buffer);
  }

  close() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch (_) { /* noop */ }
    }
  }
}

// Small toast helper used by main.js to announce reconnection. Lives here so
// the network layer owns its own UX, not in main.
export function toast(text, ms = 1800) {
  const host = document.body;
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  host.appendChild(t);
  requestAnimationFrame(() => t.classList.add('toast-in'));
  setTimeout(() => t.classList.add('toast-out'), ms);
  setTimeout(() => t.remove(), ms + 400);
}
