// Touch + keyboard input. Emits OP.INPUT only on bit-changes (edge-triggered)
// to match the protocol's "near-silent uplink" guarantee.
//
// Touch controls are drawn with vanilla DOM (absolutely-positioned divs) so
// they can sit in the same overlay layer as the HUD and respond to native
// pointer events without dragging Pixi's interaction layer into the mix.
//
// Bit layout (LSB first), mirrored from protocol.md:
//   bit 0 = up   bit 1 = down  bit 2 = left  bit 3 = right
//   bit 4 = bomb bit 5 = action

import { OP } from '../../shared/opcodes.js';

const BIT = {
  UP: 1 << 0, DOWN: 1 << 1, LEFT: 1 << 2, RIGHT: 1 << 3,
  BOMB: 1 << 4, ACTION: 1 << 5,
};

const DEADZONE = 20;       // px before the joystick decides on a direction
const JOY_RADIUS = 70;     // px from the centre to the rim of the knob

export function mountControls(sock) {
  const host = document.getElementById('overlay') || document.body;

  // --- Joystick (left thumb) ---------------------------------------------
  const joy = document.createElement('div');
  joy.className = 'ctl-joy';
  const stick = document.createElement('div');
  stick.className = 'ctl-joy-stick';
  joy.appendChild(stick);
  host.appendChild(joy);

  // --- Bomb button (right thumb) ----------------------------------------
  const bomb = document.createElement('button');
  bomb.className = 'ctl-btn ctl-bomb';
  bomb.textContent = 'B';
  bomb.setAttribute('aria-label', 'Drop bomb');
  host.appendChild(bomb);

  // --- Action / kick button -----------------------------------------------
  const act = document.createElement('button');
  act.className = 'ctl-btn ctl-act';
  act.textContent = 'K';
  act.setAttribute('aria-label', 'Kick / punch');
  host.appendChild(act);

  let bits = 0;
  let lastBits = 0;

  function emit() {
    if (bits === lastBits) return;
    lastBits = bits;
    sock.emit(OP.INPUT, bits & 0x3f);
  }

  function setBit(mask, on) {
    if (on) bits |= mask; else bits &= ~mask;
    emit();
  }

  // --- Joystick pointer handling -----------------------------------------
  let joyPid = null; // currently captured pointer id
  let joyCx = 0, joyCy = 0;

  function joyStart(ev) {
    if (joyPid !== null) return;
    joyPid = ev.pointerId;
    const r = joy.getBoundingClientRect();
    joyCx = r.left + r.width / 2;
    joyCy = r.top + r.height / 2;
    try { joy.setPointerCapture(joyPid); } catch (_) { /* not all UAs */ }
    joyMove(ev);
  }
  function joyMove(ev) {
    if (ev.pointerId !== joyPid) return;
    const dx = ev.clientX - joyCx;
    const dy = ev.clientY - joyCy;
    const d = Math.hypot(dx, dy);
    const k = d > JOY_RADIUS ? JOY_RADIUS / d : 1;
    stick.style.transform = `translate(${dx * k}px, ${dy * k}px)`;

    if (d < DEADZONE) {
      // No direction.
      bits &= ~(BIT.UP | BIT.DOWN | BIT.LEFT | BIT.RIGHT);
    } else {
      // 8-way: set whichever axes exceed deadzone.
      let nb = bits & ~(BIT.UP | BIT.DOWN | BIT.LEFT | BIT.RIGHT);
      if (Math.abs(dx) > DEADZONE * 0.5) {
        if (dx < 0) nb |= BIT.LEFT; else nb |= BIT.RIGHT;
      }
      if (Math.abs(dy) > DEADZONE * 0.5) {
        if (dy < 0) nb |= BIT.UP; else nb |= BIT.DOWN;
      }
      bits = nb;
    }
    emit();
  }
  function joyEnd(ev) {
    if (ev.pointerId !== joyPid) return;
    joyPid = null;
    stick.style.transform = 'translate(0,0)';
    bits &= ~(BIT.UP | BIT.DOWN | BIT.LEFT | BIT.RIGHT);
    emit();
  }

  joy.addEventListener('pointerdown', joyStart);
  joy.addEventListener('pointermove', joyMove);
  joy.addEventListener('pointerup', joyEnd);
  joy.addEventListener('pointercancel', joyEnd);
  joy.addEventListener('pointerleave', joyEnd);

  // --- Bomb + action: discrete bits, set on press, cleared on release.
  // Server treats BOMB as edge-triggered, so a press-release sequence yields
  // exactly one bomb drop.
  function bindBtn(el, mask) {
    el.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      el.classList.add('pressed');
      setBit(mask, true);
    });
    const release = (ev) => {
      el.classList.remove('pressed');
      setBit(mask, false);
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('pointerleave', release);
  }
  bindBtn(bomb, BIT.BOMB);
  bindBtn(act, BIT.ACTION);

  // --- Keyboard fallback for desktop ------------------------------------
  const keyMap = {
    KeyW: BIT.UP, ArrowUp: BIT.UP,
    KeyS: BIT.DOWN, ArrowDown: BIT.DOWN,
    KeyA: BIT.LEFT, ArrowLeft: BIT.LEFT,
    KeyD: BIT.RIGHT, ArrowRight: BIT.RIGHT,
    Space: BIT.BOMB,
    ShiftLeft: BIT.ACTION, ShiftRight: BIT.ACTION,
  };
  window.addEventListener('keydown', (ev) => {
    const m = keyMap[ev.code];
    if (!m) return;
    if (ev.repeat) return; // edge-triggered: ignore key-repeat noise
    ev.preventDefault();
    setBit(m, true);
  });
  window.addEventListener('keyup', (ev) => {
    const m = keyMap[ev.code];
    if (!m) return;
    setBit(m, false);
  });

  // Blur clears all bits so we don't leave the avatar walking into a wall
  // when the user alt-tabs.
  window.addEventListener('blur', () => { bits = 0; emit(); });

  return {
    destroy() {
      joy.remove();
      bomb.remove();
      act.remove();
    },
  };
}
