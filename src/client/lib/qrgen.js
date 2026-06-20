// QR-code generator — minimal, dependency-free, public-domain (CC0).
//
// Scope: byte-mode encoding, EC level L, QR versions 1..5 only.
// That covers URLs up to ~106 ASCII chars (v5 byte-mode L = 106), which is
// plenty for "http://bombman.local/?p=1". No Kanji, no numeric/alphanumeric
// optimisation, no FNC1, no structured-append. Single-file, ~300 lines.
//
// Returns a Uint8Array bit matrix (1 = dark, 0 = light) plus its side length.
// Caller renders to SVG/Canvas — we don't import any DOM here.
//
// References used (no code copied): ISO/IEC 18004 §6 and §7, Wikipedia QR
// page (CC-BY-SA, but only the tables of constants are reproduced here, and
// numerical constants are not copyrightable in any jurisdiction).

// ---- Version capacity table (byte-mode, EC level L) ----------------------
// version -> [totalCodewords, ecCodewordsPerBlock, blocksGroup1, dataCwGroup1]
// For v1..5 EC-L all blocks are identical size, so groups simplify.
const VTAB = {
  1: { tot:  26, ec:  7, blocks: 1, dataCw:  19 },
  2: { tot:  44, ec: 10, blocks: 1, dataCw:  34 },
  3: { tot:  70, ec: 15, blocks: 1, dataCw:  55 },
  4: { tot: 100, ec: 20, blocks: 1, dataCw:  80 },
  5: { tot: 134, ec: 26, blocks: 1, dataCw: 108 },
};

// Alignment-pattern centres for v1..5 (v1 has none).
const ALIGN_CENTRES = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
};

// Format-info bits for EC-L + mask 0..7, pre-XORed with 0x5412 (ISO §7.9.1).
// Pre-baked because computing the BCH(15,5) every render is wasteful.
const FORMAT_BITS_L = [
  0x77c4, 0x72f3, 0x7daa, 0x789d,
  0x662f, 0x6318, 0x6c41, 0x6976,
];

// ---- GF(256) tables for Reed-Solomon (poly 0x11d) ------------------------
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function buildGF() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

// Generator polynomial of degree `n` for RS encoding.
function rsGen(n) {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const ng = new Array(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      ng[j]     ^= g[j];
      ng[j + 1] ^= gfMul(g[j], GF_EXP[i]);
    }
    g = ng;
  }
  return g;
}

function rsEncode(data, ecLen) {
  const gen = rsGen(ecLen);
  const out = new Uint8Array(data.length + ecLen);
  out.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = out[i];
    if (coef === 0) continue;
    for (let j = 0; j < gen.length; j++) {
      out[i + j] ^= gfMul(gen[j], coef);
    }
  }
  // Top `data.length` bytes are quotient (junk); the rest is remainder.
  return out.subarray(data.length);
}

// ---- Pick the smallest version that fits ---------------------------------
function pickVersion(byteLen) {
  // Header overhead in byte mode = 4 (mode) + 8 or 16 (length) bits.
  // For v1-9, length field is 8 bits; v10+ it grows. We're v1-5 so 8 always.
  for (let v = 1; v <= 5; v++) {
    const cap = VTAB[v].dataCw * 8;
    const need = 4 + 8 + byteLen * 8;
    if (need <= cap) return v;
  }
  return -1;
}

// ---- Bit stream helper ----------------------------------------------------
class BitBuf {
  constructor() { this.bits = []; }
  put(val, n) {
    for (let i = n - 1; i >= 0; i--) this.bits.push((val >>> i) & 1);
  }
  toCodewords() {
    while (this.bits.length % 8) this.bits.push(0);
    const out = new Uint8Array(this.bits.length / 8);
    for (let i = 0; i < out.length; i++) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | this.bits[i * 8 + j];
      out[i] = b;
    }
    return out;
  }
}

// ---- Matrix + mask --------------------------------------------------------
function makeMatrix(version) {
  const size = 21 + (version - 1) * 4;
  const mod = new Uint8Array(size * size);     // module values
  const fixed = new Uint8Array(size * size);   // 1 = function pattern, untouchable
  return { size, mod, fixed };
}
const idx = (m, x, y) => y * m.size + x;
const setM = (m, x, y, v, isFixed) => {
  m.mod[idx(m, x, y)] = v;
  if (isFixed) m.fixed[idx(m, x, y)] = 1;
};

function drawFinder(m, ox, oy) {
  for (let dy = -1; dy <= 7; dy++) {
    for (let dx = -1; dx <= 7; dx++) {
      const x = ox + dx, y = oy + dy;
      if (x < 0 || y < 0 || x >= m.size || y >= m.size) continue;
      let on = 0;
      if (dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6) {
        const onRing = dx === 0 || dx === 6 || dy === 0 || dy === 6;
        const inCore = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
        on = (onRing || inCore) ? 1 : 0;
      }
      setM(m, x, y, on, 1);
    }
  }
}

function drawAlignment(m, cx, cy) {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const onRing = Math.abs(dx) === 2 || Math.abs(dy) === 2;
      const center = dx === 0 && dy === 0;
      setM(m, cx + dx, cy + dy, (onRing || center) ? 1 : 0, 1);
    }
  }
}

function drawTimingAndStatics(m, version) {
  // Timing rows: x=6 column and y=6 row, alternating from module 8 onwards.
  for (let i = 8; i < m.size - 8; i++) {
    const v = (i & 1) ^ 1;
    setM(m, i, 6, v, 1);
    setM(m, 6, i, v, 1);
  }
  // Dark module: just above bottom-left finder.
  setM(m, 8, m.size - 8, 1, 1);

  // Reserve format-info strip (filled in later).
  for (let i = 0; i < 9; i++) {
    if (!m.fixed[idx(m, i, 8)]) setM(m, i, 8, 0, 1);
    if (!m.fixed[idx(m, 8, i)]) setM(m, 8, i, 0, 1);
  }
  for (let i = 0; i < 8; i++) {
    setM(m, m.size - 1 - i, 8, 0, 1);
    setM(m, 8, m.size - 1 - i, 0, 1);
  }
}

function placeDataBits(m, bits) {
  let bi = 0;
  let upward = true;
  for (let col = m.size - 1; col > 0; col -= 2) {
    if (col === 6) col--; // skip vertical timing column
    for (let i = 0; i < m.size; i++) {
      const y = upward ? m.size - 1 - i : i;
      for (let dx = 0; dx < 2; dx++) {
        const x = col - dx;
        if (m.fixed[idx(m, x, y)]) continue;
        const bit = bi < bits.length ? bits[bi++] : 0;
        m.mod[idx(m, x, y)] = bit;
      }
    }
    upward = !upward;
  }
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x, y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => ((x / 3 | 0) + (y / 2 | 0)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(m, maskFn) {
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      if (m.fixed[idx(m, x, y)]) continue;
      if (maskFn(x, y)) m.mod[idx(m, x, y)] ^= 1;
    }
  }
}

function writeFormat(m, maskId) {
  const bits = FORMAT_BITS_L[maskId];
  // Around top-left finder (horizontal then vertical).
  for (let i = 0; i < 6; i++) m.mod[idx(m, i, 8)] = (bits >> i) & 1;
  m.mod[idx(m, 7, 8)] = (bits >> 6) & 1;
  m.mod[idx(m, 8, 8)] = (bits >> 7) & 1;
  m.mod[idx(m, 8, 7)] = (bits >> 8) & 1;
  for (let i = 9; i < 15; i++) m.mod[idx(m, 8, 14 - i)] = (bits >> i) & 1;
  // Mirror on top-right + bottom-left.
  for (let i = 0; i < 8; i++) m.mod[idx(m, m.size - 1 - i, 8)] = (bits >> i) & 1;
  for (let i = 0; i < 7; i++) m.mod[idx(m, 8, m.size - 7 + i)] = (bits >> (14 - i)) & 1;
}

// Mask penalty per ISO §7.8.3. We compute all four rules and sum.
function scoreMask(m) {
  let score = 0;
  const s = m.size;
  // Rule 1: runs of 5+ same-colour modules.
  for (let y = 0; y < s; y++) {
    let runC = m.mod[idx(m, 0, y)], runN = 1;
    for (let x = 1; x < s; x++) {
      const c = m.mod[idx(m, x, y)];
      if (c === runC) { runN++; if (runN === 5) score += 3; else if (runN > 5) score++; }
      else { runC = c; runN = 1; }
    }
  }
  for (let x = 0; x < s; x++) {
    let runC = m.mod[idx(m, x, 0)], runN = 1;
    for (let y = 1; y < s; y++) {
      const c = m.mod[idx(m, x, y)];
      if (c === runC) { runN++; if (runN === 5) score += 3; else if (runN > 5) score++; }
      else { runC = c; runN = 1; }
    }
  }
  // Rule 2: 2x2 same-colour blocks.
  for (let y = 0; y < s - 1; y++) {
    for (let x = 0; x < s - 1; x++) {
      const a = m.mod[idx(m, x, y)];
      if (a === m.mod[idx(m, x + 1, y)] &&
          a === m.mod[idx(m, x, y + 1)] &&
          a === m.mod[idx(m, x + 1, y + 1)]) score += 3;
    }
  }
  // Rule 3: finder-like pattern 10111010000 / mirrored — score 40 each.
  const pat = [1,0,1,1,1,0,1,0,0,0,0];
  for (let y = 0; y < s; y++) {
    for (let x = 0; x <= s - 11; x++) {
      let ok = true;
      for (let i = 0; i < 11; i++) if (m.mod[idx(m, x + i, y)] !== pat[i]) { ok = false; break; }
      if (ok) score += 40;
    }
  }
  for (let x = 0; x < s; x++) {
    for (let y = 0; y <= s - 11; y++) {
      let ok = true;
      for (let i = 0; i < 11; i++) if (m.mod[idx(m, x, y + i)] !== pat[i]) { ok = false; break; }
      if (ok) score += 40;
    }
  }
  // Rule 4: deviation from 50% dark.
  let dark = 0;
  for (let i = 0; i < m.mod.length; i++) dark += m.mod[i];
  const pct = (dark * 100) / m.mod.length;
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

// ---- Public: encode a text string into a bit matrix ----------------------
export function makeQR(text) {
  // Byte-mode payload (UTF-8).
  const bytes = new TextEncoder().encode(text);
  const v = pickVersion(bytes.length);
  if (v < 0) throw new Error('qrgen: payload too large for v1..5');

  // 1) Build the bit stream.
  const bb = new BitBuf();
  bb.put(0x4, 4);             // mode indicator: byte
  bb.put(bytes.length, 8);    // count field (v1..9, byte mode)
  for (const b of bytes) bb.put(b, 8);
  // Terminator (up to 4 zero bits).
  const totalDataBits = VTAB[v].dataCw * 8;
  const remaining = totalDataBits - bb.bits.length;
  bb.put(0, Math.min(4, Math.max(0, remaining)));
  // Pad to byte boundary, then pad codewords with 0xEC, 0x11 alternately.
  const codewords = Array.from(bb.toCodewords());
  const padPattern = [0xEC, 0x11];
  let padI = 0;
  while (codewords.length < VTAB[v].dataCw) {
    codewords.push(padPattern[padI++ & 1]);
  }

  // 2) Reed-Solomon: single block for v1..5 EC-L.
  const data = new Uint8Array(codewords);
  const ec = rsEncode(data, VTAB[v].ec);
  const full = new Uint8Array(data.length + ec.length);
  full.set(data); full.set(ec, data.length);

  // 3) Convert codewords to a flat bit array (MSB first).
  const bits = new Uint8Array(full.length * 8);
  for (let i = 0; i < full.length; i++) {
    for (let j = 0; j < 8; j++) bits[i * 8 + j] = (full[i] >> (7 - j)) & 1;
  }

  // 4) Build matrix + place function patterns.
  const m = makeMatrix(v);
  drawFinder(m, 0, 0);
  drawFinder(m, m.size - 7, 0);
  drawFinder(m, 0, m.size - 7);
  drawTimingAndStatics(m, v);
  for (const cx of ALIGN_CENTRES[v]) {
    for (const cy of ALIGN_CENTRES[v]) {
      // Skip centres that overlap a finder.
      if ((cx <= 8 && cy <= 8) ||
          (cx <= 8 && cy >= m.size - 9) ||
          (cx >= m.size - 9 && cy <= 8)) continue;
      drawAlignment(m, cx, cy);
    }
  }

  // 5) Place data bits.
  placeDataBits(m, bits);

  // 6) Try all 8 masks, pick the one with the lowest penalty.
  // We need to mask a copy each time (the data layer is reused).
  const baseMod = new Uint8Array(m.mod);
  let bestMask = 0, bestScore = Infinity, bestMod = null;
  for (let mk = 0; mk < 8; mk++) {
    m.mod.set(baseMod);
    applyMask(m, MASKS[mk]);
    writeFormat(m, mk);
    const sc = scoreMask(m);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mk;
      bestMod = new Uint8Array(m.mod);
    }
  }
  m.mod = bestMod;
  return { size: m.size, modules: m.mod, version: v, mask: bestMask };
}

// Render an SVG string with a quiet zone of `quiet` modules (default 4).
// `px` is the size of one module in CSS pixels — set so the final SVG
// matches your target box size: `px = boxPx / (size + 2*quiet)`.
export function qrToSVG(qr, opts = {}) {
  const quiet = opts.quiet ?? 4;
  const fg = opts.fg || '#000';
  const bg = opts.bg || '#fff';
  const total = qr.size + quiet * 2;
  const px = Math.max(1, Math.floor((opts.boxPx || 200) / total));
  const dim = total * px;
  let rects = '';
  for (let y = 0; y < qr.size; y++) {
    let runStart = -1;
    for (let x = 0; x < qr.size; x++) {
      const on = qr.modules[y * qr.size + x] === 1;
      if (on && runStart < 0) runStart = x;
      if ((!on || x === qr.size - 1) && runStart >= 0) {
        const endX = on ? x + 1 : x;
        const w = (endX - runStart) * px;
        const rx = (quiet + runStart) * px;
        const ry = (quiet + y) * px;
        rects += `<rect x="${rx}" y="${ry}" width="${w}" height="${px}"/>`;
        runStart = -1;
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" ` +
    `viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">` +
    `<rect width="${dim}" height="${dim}" fill="${bg}"/>` +
    `<g fill="${fg}">${rects}</g></svg>`
  );
}
