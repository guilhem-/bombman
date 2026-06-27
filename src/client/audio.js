// Singleton SFX/music helper built on Howler, with WebAudio-synth fallback.
//
// SFX are cheap: short WAVs preloaded once. If a wav fails to load we fall
// back to audio_synth.js which generates the same logical sound from raw
// oscillators — keeps the game audible offline or on a stripped firmware
// build that ships without /assets/sfx/.
//
// Music is optional (placeholder tracks may not be present). Tracks
// crossfade via two Howl instances; we never tear down the old one until
// its fade-out completes so there's no audible gap.

import { Howl, Howler } from 'howler';
import { Synth } from './audio_synth.js';
import { TILE, MAP_W } from '../shared/state.js';

const SFX_NAMES = ['bomb_place', 'explosion', 'pickup', 'damage'];
const SFX_VOL = 0.6;
const MUSIC_VOL = 0.3;
const DUCK_FLOOR = 0.05; // music can't go fully silent — sounds like a glitch

const sfx = Object.create(null);
const sfxOk = Object.create(null); // name -> bool; true if WAV loaded ok
let currentMusic = null;
let musicTrackName = null;
let musicTargetVol = MUSIC_VOL;
let duckUntil = 0;
let duckAmount = 0;
let unlocked = false;

// User-toggleable gates, persisted to localStorage.bombman.audio = {sfx,music}.
// Both default to OFF — fresh visitors land in silence and have to opt in via
// the HUD toggles. The persisted value (once set) takes precedence so a
// returning user keeps whatever they last picked.
let _sfxEnabled = false;
let _musicEnabled = false;
try {
  const raw = localStorage.getItem('bombman.audio');
  if (raw) {
    const o = JSON.parse(raw);
    if (typeof o.sfx === 'boolean') _sfxEnabled = o.sfx;
    if (typeof o.music === 'boolean') _musicEnabled = o.music;
  }
} catch (_) {}
// Apply the gate immediately to Howler's master volume so any earlier .play()
// (welcome splash, lobby ambience) doesn't leak audio before the user opts in.
try { if (typeof Howler !== 'undefined') Howler.volume(_sfxEnabled ? 1 : 0); } catch (_) {}
function _persistAudio() {
  try { localStorage.setItem('bombman.audio', JSON.stringify({ sfx: _sfxEnabled, music: _musicEnabled })); } catch (_) {}
}

function makeSfx(name) {
  sfxOk[name] = false;
  return new Howl({
    src: [`/assets/sfx/${name}.wav`],
    volume: SFX_VOL,
    preload: true,
    onload: () => { sfxOk[name] = true; },
    onloaderror: (_id, err) => {
      sfxOk[name] = false;
      console.warn(`[audio] sfx ${name} load fail; using synth fallback`, err);
    },
  });
}

for (const n of SFX_NAMES) sfx[n] = makeSfx(n);

// Tick that applies any active duck-then-recover envelope. We hand-roll
// this rather than schedule Howler fades because we want to *interrupt*
// the recover ramp if a second duck fires mid-fade.
function _musicTick() {
  if (!currentMusic) return;
  const now = performance.now();
  if (now >= duckUntil) {
    if (currentMusic.volume() !== musicTargetVol) {
      currentMusic.volume(musicTargetVol);
    }
    return;
  }
  const remain = (duckUntil - now);
  const total = duckAmount.total || 1;
  const u = 1 - remain / total; // 0..1 across the duck window
  // V-shape: dip fast, recover slow.
  const dip = u < 0.2 ? (u / 0.2) : 1 - (u - 0.2) / 0.8;
  const v = Math.max(DUCK_FLOOR, musicTargetVol * (1 - dip * duckAmount.amt));
  currentMusic.volume(v);
}
// Run duck management on a low-res interval. requestAnimationFrame would
// be tighter but this is fire-and-forget background audio.
setInterval(_musicTick, 30);

// Compute stereo pan + distance attenuation for play3D.
function _spatialise(worldX, worldY, listenerX, listenerY) {
  // Half the map width is "1.0" distance — anything beyond that fades fast.
  const norm = (MAP_W * 0.5);
  const dx = (worldX - listenerX) / norm;
  const dy = (worldY - listenerY) / norm;
  const dist = Math.min(2, Math.hypot(dx, dy));
  const pan = Math.max(-1, Math.min(1, dx));
  // Inverse-ish falloff: 1.0 close, ~0.25 at the map edge, ~0.1 at edge*2.
  const vol = SFX_VOL / (1 + dist * 1.4);
  return { pan, vol };
}

export const Audio = {
  // Plain 2D play (back-compat). Uses Howler if the WAV is loaded; falls
  // back to the synth if not. Both paths are gated on _sfxEnabled —
  // muting Howler's master volume covers the WAV path, but the Synth
  // fallback bypasses Howler entirely, so it needs its own gate.
  play(name) {
    if (!_sfxEnabled) return;
    const h = sfx[name];
    if (h && sfxOk[name]) {
      try { h.play(); return; } catch (e) { console.warn('[audio] play', name, e); }
    }
    Synth.play(name);
  },

  // Spatial play. (worldX,worldY) and (listenerX,listenerY) are in TILE
  // units (matches GameState.players coordinates). Quietly falls back to
  // a non-spatialised synth voice if the WAV failed to load — Howler
  // exposes stereo pan/volume per-sound-id, but the synth only knows
  // master volume, so that's the resilient choice.
  play3D(name, worldX, worldY, listenerX = worldX, listenerY = worldY) {
    if (!_sfxEnabled) return;
    const { pan, vol } = _spatialise(worldX, worldY, listenerX, listenerY);
    const h = sfx[name];
    if (h && sfxOk[name]) {
      try {
        const id = h.play();
        h.volume(vol, id);
        h.stereo(pan, id);
        return;
      } catch (e) {
        console.warn('[audio] play3D', name, e);
      }
    }
    Synth.play(name);
  },

  // Duck music for `ms`. `amount` is 0..1 — 0.6 is a typical "thump"
  // amount that drops to ~40% then recovers smoothly.
  duck(amount = 0.6, ms = 250) {
    duckAmount = { amt: Math.max(0, Math.min(1, amount)), total: ms };
    duckUntil = performance.now() + ms;
  },

  // Crossfade music: fade old out and new in over `ms`. Calling with the
  // currently-playing track is a no-op. `null` fades out and stops.
  // If the .ogg file is missing, falls back to the Synth's procedural music.
  playMusicCrossfade(track, ms = 800) {
    if (track === musicTrackName) return;
    const old = currentMusic;
    musicTrackName = track;
    // Always stop any synth fallback before changing track.
    Synth.stopMusic();
    if (track && _musicEnabled) {
      const next = new Howl({
        src: [`/assets/music/${track}.ogg`],
        loop: true,
        volume: 0,
        html5: true,
        onloaderror: () => {
          // .ogg missing — drop into synth fallback.
          if (musicTrackName === track) Synth.startMusic(track);
        },
      });
      try { next.play(); } catch (_) {}
      next.fade(0, MUSIC_VOL, ms);
      currentMusic = next;
      musicTargetVol = MUSIC_VOL;
    } else {
      currentMusic = null;
    }
    if (old) {
      try { old.fade(old.volume(), 0, ms); } catch (_) {}
      setTimeout(() => {
        try { old.stop(); old.unload(); } catch (_) {}
      }, ms + 80);
    }
  },

  // music(null) stops anything currently looping. music('lobby') swaps
  // *immediately* with no fade — kept for back-compat with main.js. New
  // code should prefer playMusicCrossfade().
  music(track) {
    if (track === musicTrackName) return;
    if (currentMusic) {
      try { currentMusic.stop(); currentMusic.unload(); } catch (_) {}
      currentMusic = null;
    }
    musicTrackName = track;
    if (!track) return;
    const h = new Howl({
      src: [`/assets/music/${track}.ogg`],
      loop: true,
      volume: MUSIC_VOL,
      html5: true,
      onloaderror: () => { /* placeholder track missing — silent no-op */ },
    });
    try { h.play(); } catch (_) {}
    currentMusic = h;
    musicTargetVol = MUSIC_VOL;
  },

  // Enable/disable gates. Flip both Howler volumes and Synth gate; persist.
  setSfxEnabled(b) {
    _sfxEnabled = !!b;
    try { Howler.volume(_sfxEnabled ? 1 : 0); } catch (_) {}
    _persistAudio();
  },
  setMusicEnabled(b) {
    _musicEnabled = !!b;
    Synth.setMusicEnabled(_musicEnabled);
    if (!_musicEnabled) {
      Synth.stopMusic();
      if (currentMusic) { try { currentMusic.volume(0); } catch (_) {} }
    } else if (currentMusic) {
      try { currentMusic.volume(musicTargetVol); } catch (_) {}
    }
    _persistAudio();
  },
  isSfxEnabled() { return _sfxEnabled; },
  isMusicEnabled() { return _musicEnabled; },

  unlockOnFirstTouch() {
    if (unlocked) return;
    const unlock = () => {
      if (unlocked) return;
      unlocked = true;
      try {
        if (Howler.ctx && Howler.ctx.state === 'suspended') Howler.ctx.resume();
      } catch (_) {}
      Synth.resume();
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('touchstart', unlock);
      window.removeEventListener('keydown', unlock);
    };
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('touchstart', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
  },
};
