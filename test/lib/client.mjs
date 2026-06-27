// Minimal headless WebSocket client for the bombman test harness.
//
// Wire format mirrors src/shared/protocol.md and src/shared/state.js. We
// import the canonical `decodeState` from the shared module so the JS
// decoder is exercised end-to-end against the C server's encoder.
//
// All multi-byte fields are little-endian. The first byte of every frame
// is the opcode (see src/shared/opcodes.js).

import { WebSocket } from 'ws';
import { OP } from '../../src/shared/opcodes.js';
import { newGameState, decodeState, TICK_HZ, MAP_W, MAP_H } from '../../src/shared/state.js';

// EVENT kinds — mirror server-c/src/game.h (1-indexed; the protocol.md
// listing is ambiguous about ordering and the C source is canonical).
export const EVT = Object.freeze({
  BOMB_PLACED:  1,
  EXPLOSION:    2,
  KILL:         3,
  PICKUP_TAKEN: 4,
  ROUND_END:    5,
  MODE_CHANGE:  6,
  PHASE_CHANGE: 7,
  LOBBY_ROSTER: 8,
  BRICK_BROKEN: 9,
});

export const PHASE = Object.freeze({
  LOBBY:      0,
  COUNTDOWN:  1,
  MATCH:      2,
  ROUND_END:  3,
  MATCH_END:  4,
});

export class FakeClient {
  constructor(url, opts = {}) {
    this.url = url;
    this.verbose = !!opts.verbose;
    this.tag = opts.tag || '';
    this.ws = null;
    this._handlers = new Map(); // op -> Set<fn>
    this._decodedHandlers = new Map(); // 'welcome'|'state'|'event' -> Set<fn>
    this._lastInputBits = -1; // sentinel: forces first send to go through

    // Populated once WELCOME arrives.
    this.playerId = -1;
    this.tickHz = 0;
    this.mapW = 0;
    this.mapH = 0;
    this.seed = 0;

    // Game-state mirror — filled in by decodeState() on every STATE.
    this.gs = newGameState(0, 0);

    // Stats — handy for load tests and assertions.
    this.stats = {
      stateCount: 0,
      stateBytesTotal: 0,
      eventCount: 0,
      lastStateAt: 0,
    };
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { perMessageDeflate: false });
      this.ws = ws;
      ws.binaryType = 'arraybuffer';

      const onOpen = () => {
        ws.removeListener('error', onError);
        resolve();
      };
      const onError = (err) => {
        ws.removeListener('open', onOpen);
        reject(err);
      };
      ws.once('open', onOpen);
      ws.once('error', onError);

      ws.on('message', (data, isBinary) => {
        let u8;
        if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
        else if (Buffer.isBuffer(data)) u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        else if (data instanceof Uint8Array) u8 = data;
        else return;
        if (u8.length < 1) return;
        const op = u8[0];
        if (this.verbose) {
          // eslint-disable-next-line no-console
          console.log(`[${this.tag}] rx op=0x${op.toString(16)} len=${u8.length}`);
        }
        this._dispatchRaw(op, u8);
        this._maybeDecode(op, u8);
      });

      ws.on('close', () => {
        this._dispatchDecoded('close', null);
      });
      ws.on('error', () => { /* swallow post-open errors */ });
    });
  }

  // -- frame senders --------------------------------------------------------

  sendHello(name, color, mode, flags = null) {
    const enc = new TextEncoder().encode(String(name).slice(0, 12));
    if (enc.length > 12) throw new Error('hello name too long');
    const hasFlags = flags !== null && flags !== undefined;
    const total = 1 /*op*/ + 1 /*nameLen*/ + enc.length + 1 /*color*/ + 1 /*mode*/ + (hasFlags ? 1 : 0);
    const buf = new Uint8Array(total);
    let o = 0;
    buf[o++] = OP.HELLO;
    buf[o++] = enc.length;
    buf.set(enc, o); o += enc.length;
    buf[o++] = color & 7;
    buf[o++] = mode & 3;
    if (hasFlags) buf[o++] = flags & 0xff;
    this._send(buf);
  }

  sendInput(bits) {
    bits = bits & 0x7f; // bit 6 = ready (LOBBY-only), bit 7 reserved
    if (bits === this._lastInputBits) return false; // edge-triggered: skip
    this._lastInputBits = bits;
    const buf = new Uint8Array(2);
    buf[0] = OP.INPUT;
    buf[1] = bits;
    this._send(buf);
    return true;
  }

  // Toggle the LOBBY-only ready bit. The server drops bit 6 from gameplay
  // bits once phase != LOBBY, so this is safe to leave set across the
  // countdown transition without bleeding into a movement input.
  sendReady(on) {
    return this.sendInput(on ? 0x40 : 0x00);
  }

  sendPing(nonce) {
    const buf = new Uint8Array(2);
    buf[0] = OP.PING;
    buf[1] = nonce & 0xff;
    this._send(buf);
  }

  _send(u8) {
    if (this.verbose) {
      // eslint-disable-next-line no-console
      console.log(`[${this.tag}] tx op=0x${u8[0].toString(16)} len=${u8.length}`);
    }
    this.ws.send(u8);
  }

  // -- handlers -------------------------------------------------------------

  // Raw frames by opcode. Callback receives the full Uint8Array (incl op byte).
  on(op, cb) {
    let set = this._handlers.get(op);
    if (!set) { set = new Set(); this._handlers.set(op, set); }
    set.add(cb);
    return () => set.delete(cb);
  }

  // Decoded events: 'welcome', 'state', 'event', 'close'.
  onDecoded(kind, cb) {
    let set = this._decodedHandlers.get(kind);
    if (!set) { set = new Set(); this._decodedHandlers.set(kind, set); }
    set.add(cb);
    return () => set.delete(cb);
  }

  _dispatchRaw(op, u8) {
    const set = this._handlers.get(op);
    if (!set) return;
    for (const fn of set) {
      try { fn(u8); } catch (e) { console.error('[client] handler', e); }
    }
  }

  _dispatchDecoded(kind, payload) {
    const set = this._decodedHandlers.get(kind);
    if (!set) return;
    for (const fn of set) {
      try { fn(payload); } catch (e) { console.error('[client] handler', e); }
    }
  }

  _maybeDecode(op, u8) {
    if (op === OP.WELCOME) {
      // [u8 op][u8 pid][u8 tickHz][u8 mapW][u8 mapH][u16 seed]
      if (u8.length < 7) return;
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      this.playerId = u8[1];
      this.tickHz   = u8[2];
      this.mapW     = u8[3];
      this.mapH     = u8[4];
      this.seed     = dv.getUint16(5, true);
      this.gs.seed  = this.seed;
      this._dispatchDecoded('welcome', {
        playerId: this.playerId, tickHz: this.tickHz,
        mapW: this.mapW, mapH: this.mapH, seed: this.seed,
      });
    } else if (op === OP.STATE) {
      try {
        decodeState(u8, this.gs);
        this.stats.stateCount++;
        this.stats.stateBytesTotal += u8.length;
        this.stats.lastStateAt = Date.now();
        this._dispatchDecoded('state', this.gs);
      } catch (e) {
        if (this.verbose) console.error(`[${this.tag}] decodeState failed`, e);
      }
    } else if (op === OP.EVENT) {
      this.stats.eventCount++;
      const evt = this._parseEvent(u8);
      if (evt) this._dispatchDecoded('event', evt);
    }
  }

  _parseEvent(u8) {
    if (u8.length < 2) return null;
    const kind = u8[1];
    switch (kind) {
      case EVT.BOMB_PLACED:
        if (u8.length < 6) return null;
        return { kind, ownerId: u8[2], tx: u8[3], ty: u8[4], power: u8[5] };
      case EVT.EXPLOSION:
        if (u8.length < 5) return null;
        return {
          kind, tx: u8[2], ty: u8[3], power: u8[4],
          /* arm reaches added in the wire format — payload grew from 5→9 B. */
          reachE: u8.length >= 9 ? u8[5] : u8[4],
          reachW: u8.length >= 9 ? u8[6] : u8[4],
          reachS: u8.length >= 9 ? u8[7] : u8[4],
          reachN: u8.length >= 9 ? u8[8] : u8[4],
        };
      case EVT.KILL:
        if (u8.length < 4) return null;
        return { kind, byId: u8[2], victimId: u8[3] };
      case EVT.PICKUP_TAKEN:
        if (u8.length < 6) return null;
        return { kind, playerId: u8[2], tx: u8[3], ty: u8[4], pickup: u8[5] };
      case EVT.ROUND_END:
        if (u8.length < 3) return null;
        return { kind, winnerId: u8[2] };
      case EVT.MODE_CHANGE:
        if (u8.length < 3) return null;
        return { kind, mode: u8[2] };
      case EVT.PHASE_CHANGE:
        if (u8.length < 4) return null;
        return { kind, phase: u8[2], countdown: u8[3] };
      default:
        return { kind, raw: u8.slice(2) };
    }
  }

  // -- lifecycle ------------------------------------------------------------

  close() {
    if (!this.ws) return;
    try { this.ws.close(); } catch (_) {}
    this.ws = null;
  }
}

// Convenience: wait for the next decoded WELCOME (resolves with the payload).
export function awaitWelcome(client, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      off();
      reject(new Error(`WELCOME timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    const off = client.onDecoded('welcome', (w) => {
      clearTimeout(t);
      off();
      resolve(w);
    });
  });
}

// Convenience: resolve after N decoded STATE packets have arrived.
export function awaitStates(client, count, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let seen = 0;
    const t = setTimeout(() => {
      off();
      reject(new Error(`only got ${seen}/${count} STATEs after ${timeoutMs}ms`));
    }, timeoutMs);
    const off = client.onDecoded('state', () => {
      seen++;
      if (seen >= count) {
        clearTimeout(t);
        off();
        resolve(seen);
      }
    });
  });
}

// Convenience: sleep helper.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait for a PHASE_CHANGE event matching `phase`. Default = MATCH (2), which
// is what most gameplay tests want: ready up, then await match start before
// driving inputs. Times out — caller should pad for the 3-second countdown.
export function awaitPhase(client, phase = PHASE.MATCH, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      off();
      reject(new Error(`phase ${phase} not reached within ${timeoutMs}ms`));
    }, timeoutMs);
    const off = client.onDecoded('event', (e) => {
      if (e.kind !== EVT.PHASE_CHANGE || e.phase !== phase) return;
      clearTimeout(t);
      off();
      resolve(e);
    });
  });
}

// Ready up all clients and wait for the match to start. The server gates on
// "every alive human ready" so we toggle the ready bit on each, then await
// PHASE_CHANGE → MATCH on the first one (broadcast → all clients see it).
export async function readyAndStartMatch(clients, timeoutMs = 7000) {
  const wait = awaitPhase(clients[0], PHASE.MATCH, timeoutMs);
  for (const c of clients) c.sendReady(true);
  return wait;
}

export { TICK_HZ, MAP_W, MAP_H };
