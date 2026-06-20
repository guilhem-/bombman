// Screen-level transitions: iris wipe (mask circle), full-screen colour
// flash, and a generic DOM crossfade. All animation is ticker-driven via
// the tween util so they respect tab-hidden throttling.
//
// The Pixi mask layer is created lazily on the first call; subsequent
// calls reuse it. We always reach for the existing #overlay DOM container
// so transitions stack above the HUD and below the lobby/splash.

import { Container, Graphics } from 'pixi.js';
import { tween } from '../lib/tween.js';

let _app = null;
let _layer = null;
let _maskGfx = null;
let _flashGfx = null;

// One-time wiring — main.js calls this with the Pixi app once it exists.
export function attachTransitions(app) {
  if (_app === app) return;
  _app = app;
  _layer = new Container();
  _layer.label = 'transitions';
  _layer.zIndex = 9999;
  app.stage.addChild(_layer);

  // Reposition on resize so the wipe stays full-screen.
  const onResize = () => {
    if (_maskGfx) _redrawMask();
    if (_flashGfx) _redrawFlash();
  };
  window.addEventListener('resize', onResize);
}

function _viewport() {
  if (!_app) return { w: window.innerWidth, h: window.innerHeight };
  return {
    w: _app.renderer.width / _app.renderer.resolution,
    h: _app.renderer.height / _app.renderer.resolution,
  };
}

function _redrawMask() {
  if (!_maskGfx) return;
  const { w, h } = _viewport();
  _maskGfx.position.set(w / 2, h / 2);
}

function _redrawFlash() {
  if (!_flashGfx) return;
  const { w, h } = _viewport();
  _flashGfx.clear().rect(0, 0, w, h).fill({ color: _flashGfx._color });
}

// Iris wipe.
//   direction 'in'  — opens from black to clear (use on round start).
//   direction 'out' — closes from clear to black (use on round end).
// Returns a Promise that resolves when the animation completes.
export function irisWipe(durationMs = 600, direction = 'in') {
  if (!_app) return Promise.resolve();
  const { w, h } = _viewport();
  const maxR = Math.hypot(w, h) * 0.55;

  if (!_maskGfx) {
    _maskGfx = new Graphics();
    _layer.addChild(_maskGfx);
  }

  const startR = direction === 'in' ? 0 : maxR;
  const endR = direction === 'in' ? maxR : 0;

  // Draw the "covering" black: a big rect with a transparent hole in the
  // middle. We use Pixi's even-odd fill via a circular cutout — but for
  // simplicity here we layer two graphics with a destination-out blend.
  // Cleaner approach: one Graphics, redrawn each frame with the donut.
  _maskGfx.visible = true;
  _maskGfx.position.set(w / 2, h / 2);

  const state = { r: startR };
  const redraw = () => {
    _maskGfx.clear();
    // Outer rect (centered at the graphic's origin which we placed at the
    // screen center, so use negative half-extents).
    _maskGfx
      .rect(-w, -h, w * 2, h * 2)
      .fill({ color: 0x000000 })
      .circle(0, 0, Math.max(0, state.r))
      .cut(); // Pixi v8: subtracts the circle from the running fill
  };
  redraw();

  return tween({
    obj: state,
    props: { r: endR },
    duration: durationMs,
    ease: direction === 'in' ? 'outCubic' : 'inQuad',
    onUpdate: redraw,
    onComplete: () => {
      if (direction === 'in') {
        _maskGfx.clear();
        _maskGfx.visible = false;
      }
    },
  }).promise;
}

// Full-screen tinted flash, fades to transparent.
//   color  — 24-bit RGB (e.g. 0xff3333 for damage)
//   ms     — total fade time
export function flash(color = 0xffffff, durationMs = 220) {
  if (!_app) return Promise.resolve();
  if (!_flashGfx) {
    _flashGfx = new Graphics();
    _flashGfx._color = color;
    _layer.addChild(_flashGfx);
  }
  _flashGfx._color = color;
  _redrawFlash();
  _flashGfx.visible = true;
  _flashGfx.alpha = 0.7;

  return tween({
    obj: _flashGfx,
    props: { alpha: 0 },
    duration: durationMs,
    ease: 'outQuad',
    onComplete: () => { _flashGfx.visible = false; },
  }).promise;
}

// Crossfade two DOM elements. `from` fades out while `to` fades in over
// the same window. Both should already be in the DOM with display set.
export function crossfade(fromEl, toEl, durationMs = 200) {
  const tasks = [];
  if (fromEl) {
    fromEl.style.opacity = String(fromEl.style.opacity || 1);
    tasks.push(tween({
      obj: fromEl.style,
      props: { opacity: 0 },
      duration: durationMs,
      ease: 'outQuad',
      onComplete: () => { fromEl.style.display = 'none'; },
    }).promise);
  }
  if (toEl) {
    toEl.style.display = '';
    toEl.style.opacity = '0';
    tasks.push(tween({
      obj: toEl.style,
      props: { opacity: 1 },
      duration: durationMs,
      ease: 'outQuad',
    }).promise);
  }
  return Promise.all(tasks);
}
