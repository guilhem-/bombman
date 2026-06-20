// Camera helper. We don't run a true scrolling camera (classic map fits the
// viewport) but we DO want screen shake — and the cleanest way to apply
// shake is to wrap the World container in a pivoting parent and nudge that
// each tick. World.followLocalPlayer() still sets World.x/y; the camera
// adds a *delta* on top via this.x/y so the two don't fight.

import { Container } from 'pixi.js';

export class Camera extends Container {
  constructor(child) {
    super();
    this.label = 'camera';
    this.child = child;
    if (child) this.addChild(child);

    // Active shake state. Decays linearly to zero over `dur`.
    this._shakeAmp = 0;     // current peak displacement, logical px
    this._shakeDur = 0;     // total duration in ms
    this._shakeElapsed = 0; // since shake began
    this._baseX = 0;
    this._baseY = 0;
  }

  // Trigger a shake. Higher amplitude overrides a weaker one already running
  // (so a big explosion isn't drowned out by a tiny one earlier in the same
  // tick). Duration extends to whichever's longer.
  shake(amplitude, durationMs) {
    if (amplitude <= 0 || durationMs <= 0) return;
    if (amplitude >= this._shakeAmp || this._shakeElapsed / Math.max(1, this._shakeDur) > 0.6) {
      this._shakeAmp = Math.max(this._shakeAmp, amplitude);
      this._shakeDur = Math.max(this._shakeDur - this._shakeElapsed, durationMs);
      this._shakeElapsed = 0;
    }
  }

  // Drive the camera. dtMs is the elapsed wall-clock since last update.
  step(dtMs) {
    if (this._shakeAmp <= 0) {
      if (this.x !== this._baseX) this.x = this._baseX;
      if (this.y !== this._baseY) this.y = this._baseY;
      return;
    }
    this._shakeElapsed += dtMs;
    const remaining = Math.max(0, 1 - this._shakeElapsed / this._shakeDur);
    // Quadratic decay feels nicer than linear (heavy at the start, gentle
    // at the tail — matches the bass response of a real boom).
    const decay = remaining * remaining;
    const amp = this._shakeAmp * decay;
    this.x = this._baseX + (Math.random() * 2 - 1) * amp;
    this.y = this._baseY + (Math.random() * 2 - 1) * amp;
    if (remaining <= 0) {
      this._shakeAmp = 0;
      this._shakeDur = 0;
      this._shakeElapsed = 0;
      this.x = this._baseX;
      this.y = this._baseY;
    }
  }

  // Caller sets the "rest" position when fitting the world into the
  // viewport — that becomes the origin we shake around.
  setBase(x, y) {
    this._baseX = x;
    this._baseY = y;
    if (this._shakeAmp <= 0) {
      this.x = x;
      this.y = y;
    }
  }
}
