// Wire opcodes shared by client (JS) and server (C must mirror these).
export const OP = {
  HELLO: 1,   // C->S: client greeting (name, version)
  WELCOME: 2, // S->C: assigned player id + match config
  INPUT: 3,   // C->S: per-tick input bitfield (move + bomb)
  STATE: 4,   // S->C: snapshot of authoritative game state
  EVENT: 5,   // S->C: discrete events (explosion, pickup, death)
  CHAT: 6,    // C<->S: short text / emote payload
  PING: 7,    // C->S: keepalive with client timestamp
  PONG: 8,    // S->C: echo of PING for RTT measurement
  LOBBY_CMD: 9, // C->S: lobby-phase config commands (add bot / wins target / ...)
};

// LOBBY_CMD sub-commands. Payload after [op][cmd] is sub-command specific.
export const LOBBY_CMD = Object.freeze({
  ADD_BOT:         1, // [u8 level 0..2]
  REMOVE_ALL_BOTS: 2, // (no args)
  REMOVE_BOT:      3, // [u8 pid]
  SET_WINS_TARGET: 4, // [u8 N 1..9]
});

// EVENT kinds — must match server-c/src/game.h.
export const EVT = Object.freeze({
  BOMB_PLACED: 1,
  EXPLOSION: 2,    // [u8 tx][u8 ty][u8 power][u8 reachE][u8 reachW][u8 reachS][u8 reachN]
  KILL: 3,
  PICKUP_TAKEN: 4,
  ROUND_END: 5,
  MODE_CHANGE: 6,
  PHASE_CHANGE: 7,
  LOBBY_ROSTER: 8,
  BRICK_BROKEN: 9, // [u8 tx][u8 ty] — per-brick shatter animation
});

// Phase values transported in PHASE_CHANGE.payload[0].
export const PHASE = Object.freeze({
  LOBBY: 0,
  COUNTDOWN: 1,
  MATCH: 2,
  ROUND_END: 3,
  MATCH_END: 4,
});

// INPUT bitfield positions (mirrors protocol.md).
export const IN_BIT = Object.freeze({
  UP: 1 << 0, DOWN: 1 << 1, LEFT: 1 << 2, RIGHT: 1 << 3,
  BOMB: 1 << 4, ACTION: 1 << 5,
  READY: 1 << 6, // LOBBY-only toggle
});
