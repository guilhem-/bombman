// Tiny tween util. No deps, no setTimeout — driven by Pixi's shared ticker so
// animations correctly pause when the tab is hidden (browsers throttle the
// ticker to zero in that state instead of the unbounded drift you get from
// setInterval).
//
// Usage:
//   tween({ obj: sprite, props: { x: 100, alpha: 0 }, duration: 300,
//           ease: 'outQuad', onComplete: () => ... });
//   const t = tween({...}); t.cancel();
//
// tween() returns an object with .cancel() and .promise.

import { Ticker } from 'pixi.js';

// Easing functions. All take t in [0,1] and return a value in [0,1] (back
// can overshoot slightly past 1 then settle — that's the whole point).
export const EASE = {
  linear:    (t) => t,
  outQuad:   (t) => 1 - (1 - t) * (1 - t),
  inQuad:    (t) => t * t,
  inOutQuad: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
  outCubic:  (t) => 1 - Math.pow(1 - t, 3),
  outBack:   (t) => {
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  },
  outElastic: (t) => {
    const c4 = (2 * Math.PI) / 3;
    return t === 0 ? 0 : t === 1 ? 1
      : Math.pow(2, -10 * t) * Math.sin((t * 10 - 0.75) * c4) + 1;
  },
};

// Internal: every active tween shares the same Ticker.shared listener via
// a single dispatcher. This keeps ticker.add() overhead constant even with
// dozens of in-flight tweens.
const _active = new Set();
let _listenerAttached = false;
let _lastTs = 0;

function _tickAll() {
  const now = performance.now();
  const dt = _lastTs === 0 ? 0 : now - _lastTs;
  _lastTs = now;
  for (const t of _active) t._step(dt);
}

function _attach() {
  if (_listenerAttached) return;
  _listenerAttached = true;
  _lastTs = performance.now();
  Ticker.shared.add(_tickAll);
}

export function tween({ obj, props, duration = 250, ease = 'outQuad', onComplete, onUpdate }) {
  _attach();
  const easeFn = typeof ease === 'function' ? ease : (EASE[ease] || EASE.outQuad);
  const keys = Object.keys(props);
  const from = {};
  for (const k of keys) from[k] = obj[k];

  let elapsed = 0;
  let done = false;
  let resolveFn;
  const promise = new Promise((res) => { resolveFn = res; });

  const handle = {
    cancel() {
      if (done) return;
      done = true;
      _active.delete(handle);
      resolveFn(false);
    },
    promise,
    _step(dt) {
      if (done) return;
      elapsed += dt;
      const raw = duration <= 0 ? 1 : Math.min(1, elapsed / duration);
      const t = easeFn(raw);
      for (const k of keys) {
        obj[k] = from[k] + (props[k] - from[k]) * t;
      }
      if (onUpdate) {
        try { onUpdate(t); } catch (e) { console.error('[tween] onUpdate', e); }
      }
      if (raw >= 1) {
        done = true;
        _active.delete(handle);
        if (onComplete) {
          try { onComplete(); } catch (e) { console.error('[tween] onComplete', e); }
        }
        resolveFn(true);
      }
    },
  };
  _active.add(handle);
  return handle;
}

// Convenience: pause for `ms`, ticker-driven (NOT setTimeout). Returns a
// Promise that resolves true after the duration.
export function delay(ms) {
  return tween({ obj: { _: 0 }, props: { _: 1 }, duration: ms, ease: 'linear' }).promise;
}
