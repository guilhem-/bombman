// Animated welcome splash. Bounces each letter of BOMBMAN in one at a time,
// then a fuse-burning cursor sweeps across them, then "TAP TO JOIN". Resolves
// on first tap/click so callers can chain into the lobby.

const LETTERS = 'BOMBMAN'.split('');
const LETTER_STAGGER_MS = 120;
const FUSE_MS = 900;
const HOLD_MS = 300;

export function playWelcome() {
  return new Promise((resolve) => {
    const host = document.getElementById('overlay') || document.body;
    const wrap = document.createElement('div');
    wrap.className = 'welcome-wrap';

    const title = document.createElement('div');
    title.className = 'welcome-title';
    LETTERS.forEach((ch) => {
      const span = document.createElement('span');
      span.className = 'welcome-letter';
      span.textContent = ch;
      title.appendChild(span);
    });
    wrap.appendChild(title);

    const fuse = document.createElement('div');
    fuse.className = 'welcome-fuse';
    wrap.appendChild(fuse);

    const tap = document.createElement('div');
    tap.className = 'welcome-tap';
    tap.textContent = 'TAP TO JOIN';
    wrap.appendChild(tap);

    host.appendChild(wrap);

    // Bounce letters in.
    [...title.children].forEach((el, i) => {
      setTimeout(() => el.classList.add('welcome-letter-in'), i * LETTER_STAGGER_MS);
    });

    // Drag fuse across the title, then reveal TAP.
    const fuseStart = LETTERS.length * LETTER_STAGGER_MS + HOLD_MS;
    setTimeout(() => fuse.classList.add('welcome-fuse-burn'), fuseStart);
    setTimeout(() => tap.classList.add('welcome-tap-in'), fuseStart + FUSE_MS);

    let dismissed = false;
    const done = () => {
      if (dismissed) return;
      dismissed = true;
      wrap.removeEventListener('pointerdown', done);
      window.removeEventListener('keydown', onKey);
      // Stop swallowing pointer events immediately so a fast second tap on
      // the lobby's JOIN button isn't eaten by the fading welcome wrap.
      wrap.style.pointerEvents = 'none';
      wrap.classList.add('welcome-out');
      // Hand control to the caller right away — lobby can mount underneath
      // while we keep the wrap around just for the 250 ms opacity fade.
      resolve();
      setTimeout(() => { wrap.remove(); }, 250);
    };
    const onKey = (ev) => { if (ev.code === 'Space' || ev.code === 'Enter') done(); };
    wrap.addEventListener('pointerdown', done);
    window.addEventListener('keydown', onKey);
  });
}
