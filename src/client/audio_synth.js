// Procedural SFX fallback. Pure WebAudio, no deps. Howler can't synthesise
// so we run a parallel AudioContext just for this. If audio.js can't load
// /assets/sfx/*.wav (404, decode error, offline) it falls back to these.
//
// All sounds are short (≤ 400 ms) and built from a handful of cheap nodes
// per shot. Worst-case six concurrent voices fits comfortably under any
// mainstream AudioContext's scheduler budget.

let _ctx = null;
let _master = null;

function ctx() {
  if (_ctx) return _ctx;
  try {
    _ctx = new (window.AudioContext || window.webkitAudioContext)();
    _master = _ctx.createGain();
    _master.gain.value = 0.5;
    _master.connect(_ctx.destination);
  } catch (e) {
    console.warn('[audio_synth] no WebAudio', e);
    _ctx = null;
  }
  return _ctx;
}

// Try to resume — browsers suspend audio contexts until a user gesture.
export function resumeSynth() {
  const c = ctx();
  if (!c) return;
  if (c.state === 'suspended') {
    try { c.resume(); } catch (_) {}
  }
}

// --- voice primitives ------------------------------------------------------

function envGain(start, peak, sustainTime, releaseTime) {
  const c = ctx();
  if (!c) return null;
  const g = c.createGain();
  const now = c.currentTime;
  g.gain.setValueAtTime(start, now);
  g.gain.linearRampToValueAtTime(peak, now + 0.005);
  g.gain.linearRampToValueAtTime(peak * 0.6, now + sustainTime);
  g.gain.exponentialRampToValueAtTime(0.001, now + sustainTime + releaseTime);
  return g;
}

function noiseBuffer(durationSec) {
  const c = ctx();
  if (!c) return null;
  const samples = (c.sampleRate * durationSec) | 0;
  const buf = c.createBuffer(1, samples, c.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < samples; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

// --- SFX -------------------------------------------------------------------

// Bomb place: square wave 220 -> 110 Hz over 200 ms.
function bomb_place() {
  const c = ctx();
  if (!c) return;
  const o = c.createOscillator();
  o.type = 'square';
  const now = c.currentTime;
  o.frequency.setValueAtTime(220, now);
  o.frequency.exponentialRampToValueAtTime(110, now + 0.2);
  const g = envGain(0.0001, 0.18, 0.05, 0.18);
  o.connect(g).connect(_master);
  o.start(now);
  o.stop(now + 0.25);
}

// Explosion: filtered white noise burst, 400 ms.
function explosion() {
  const c = ctx();
  if (!c) return;
  const buf = noiseBuffer(0.4);
  if (!buf) return;
  const src = c.createBufferSource();
  src.buffer = buf;
  const filt = c.createBiquadFilter();
  filt.type = 'lowpass';
  const now = c.currentTime;
  filt.frequency.setValueAtTime(1800, now);
  filt.frequency.exponentialRampToValueAtTime(200, now + 0.35);
  const g = envGain(0.0001, 0.45, 0.08, 0.32);
  src.connect(filt).connect(g).connect(_master);
  src.start(now);
  src.stop(now + 0.45);
}

// Pickup: rising 3-note sine arpeggio (G C E).
function pickup() {
  const c = ctx();
  if (!c) return;
  const notes = [392.0, 523.25, 659.25];
  const dur = 0.06;
  notes.forEach((f, i) => {
    const o = c.createOscillator();
    o.type = 'sine';
    o.frequency.value = f;
    const now = c.currentTime + i * dur;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.25, now + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.02);
    o.connect(g).connect(_master);
    o.start(now);
    o.stop(now + dur + 0.05);
  });
}

// Damage: downsweep saw 440 -> 110 Hz over 160 ms.
function damage() {
  const c = ctx();
  if (!c) return;
  const o = c.createOscillator();
  o.type = 'sawtooth';
  const now = c.currentTime;
  o.frequency.setValueAtTime(440, now);
  o.frequency.exponentialRampToValueAtTime(110, now + 0.16);
  const g = envGain(0.0001, 0.28, 0.04, 0.14);
  o.connect(g).connect(_master);
  o.start(now);
  o.stop(now + 0.2);
}

// Kill: pitched explosion — noise burst with a sub-bass hit.
function kill() {
  explosion();
  const c = ctx();
  if (!c) return;
  const o = c.createOscillator();
  o.type = 'sine';
  const now = c.currentTime;
  o.frequency.setValueAtTime(140, now);
  o.frequency.exponentialRampToValueAtTime(45, now + 0.18);
  const g = envGain(0.0001, 0.5, 0.05, 0.18);
  o.connect(g).connect(_master);
  o.start(now);
  o.stop(now + 0.25);
}

// UI tick.
function button_click() {
  const c = ctx();
  if (!c) return;
  const o = c.createOscillator();
  o.type = 'square';
  o.frequency.value = 880;
  const now = c.currentTime;
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, now);
  g.gain.linearRampToValueAtTime(0.15, now + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
  o.connect(g).connect(_master);
  o.start(now);
  o.stop(now + 0.05);
}

const VOICES = { bomb_place, explosion, pickup, damage, kill, button_click };

// --- Synth music -----------------------------------------------------------
// Same approach as snake/web/fx.js Sound module: each note schedules its own
// short osc.start/stop pair via setTimeout, no setInterval-driven gain
// envelopes. 3 voices: lead (triangle), bass (sawtooth low), kick (sine 60Hz).

let _musicTimer = null;
let _musicOn = true;
let _trackPlaying = null;
let _step = 0;

// 90 bpm lobby — chill major arpeggio
const LOBBY = {
  bpm: 90, loop: true,
  // lead notes (one per step), Hz
  lead: [523, 659, 784, 1047, 784, 659, 523, 0,
         587, 740, 880, 1175, 880, 740, 587, 0],
  bass: [131, 0, 0, 0, 175, 0, 0, 0, 147, 0, 0, 0, 196, 0, 0, 0],
  kick: "k...s...k...s...",
};
// 130 bpm match — driving minor riff
const MATCH = {
  bpm: 130, loop: true,
  lead: [440, 0, 523, 587, 659, 587, 523, 440,
         392, 0, 523, 659, 587, 523, 440, 0],
  bass: [110, 0, 110, 0, 131, 0, 131, 0, 98, 0, 98, 0, 117, 0, 117, 0],
  kick: "k.s.k.s.k.s.k.shs",
};
// Triumphant short jingle (non-looping) — Cmaj arpeggio up + flourish
const VICTORY = {
  bpm: 140, loop: false,
  lead: [523, 659, 784, 1047, 0, 1047, 1319, 1047, 784, 1047, 0, 0],
  bass: [131, 0, 0, 196, 0, 0, 175, 0, 131, 0, 0, 0],
  kick: "k...s...k...",
};
const TRACKS = { lobby: LOBBY, match: MATCH, victory: VICTORY };

function _playLeadNote(c, freq, t0, dur) {
  if (!freq) return;
  const o = c.createOscillator();
  o.type = 'triangle';
  o.frequency.setValueAtTime(freq, t0);
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(0.08, t0 + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(_master);
  o.start(t0); o.stop(t0 + dur + 0.02);
}

function _playBassNote(c, freq, t0, dur) {
  if (!freq) return;
  const o = c.createOscillator();
  o.type = 'sawtooth';
  o.frequency.setValueAtTime(freq, t0);
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(0.06, t0 + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(_master);
  o.start(t0); o.stop(t0 + dur + 0.02);
}

function _playKickHit(c, t0) {
  const o = c.createOscillator();
  o.type = 'sine';
  o.frequency.setValueAtTime(60, t0);
  o.frequency.exponentialRampToValueAtTime(35, t0 + 0.1);
  const g = c.createGain();
  g.gain.setValueAtTime(0.18, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.12);
  o.connect(g).connect(_master);
  o.start(t0); o.stop(t0 + 0.14);
}

function _musicStep() {
  const c = ctx();
  if (!c) { _musicTimer = setTimeout(_musicStep, 200); return; }
  const tr = TRACKS[_trackPlaying];
  if (!tr) { _musicTimer = null; return; }
  const stepDur = 30 / tr.bpm; // seconds per step (eighth note)
  if (_musicOn) {
    const t0 = c.currentTime;
    const len = tr.lead.length;
    const idx = _step % len;
    const noteDur = Math.min(0.2, stepDur * 0.95);
    _playLeadNote(c, tr.lead[idx], t0, noteDur);
    _playBassNote(c, tr.bass[idx % tr.bass.length], t0, Math.min(0.2, stepDur * 1.8));
    const d = tr.kick[idx % tr.kick.length];
    if (d === 'k' || d === 's') _playKickHit(c, t0);
  }
  _step++;
  if (!tr.loop && _step >= tr.lead.length) {
    _musicTimer = null;
    _trackPlaying = null;
    return;
  }
  _musicTimer = setTimeout(_musicStep, stepDur * 1000);
}

export const Synth = {
  play(name) {
    const fn = VOICES[name];
    if (!fn) return false;
    try { fn(); return true; } catch (e) {
      console.warn('[audio_synth] voice failed', name, e);
      return false;
    }
  },
  has(name) { return !!VOICES[name]; },
  resume: resumeSynth,

  startMusic(trackName) {
    if (!TRACKS[trackName]) return;
    if (_trackPlaying === trackName && _musicTimer) return;
    if (_musicTimer) { clearTimeout(_musicTimer); _musicTimer = null; }
    _trackPlaying = trackName;
    _step = 0;
    if (!ctx()) return;
    _musicStep();
  },
  stopMusic() {
    if (_musicTimer) { clearTimeout(_musicTimer); _musicTimer = null; }
    _trackPlaying = null;
  },
  setMusicEnabled(b) { _musicOn = !!b; },
};
