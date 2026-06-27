#!/usr/bin/env node
// Placeholder asset generator for bombman.
// Produces flat-color sprite atlases (PNG) and simple SFX (WAV).
// Zero dependencies — uses Node's built-in zlib for PNG IDAT compression.
// All output is CC0 (this project).

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const A = (p) => resolve(ROOT, 'src', 'client', 'public', 'assets', p);

// ---------- Tiny PNG encoder ----------
// Writes an 8-bit RGBA PNG from a Uint8Array of width*height*4 bytes.
// CRC32 table for PNG chunks.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function u32be(n) {
  return Buffer.from([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}
function chunk(type, data) {
  const len = u32be(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = u32be(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}
function encodePNG(width, height, rgba) {
  // Add 1 filter byte (0 = None) per scanline.
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy ? rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
              : Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.concat([u32be(width), u32be(height), Buffer.from([8, 6, 0, 0, 0])]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- Drawing helpers on an RGBA buffer ----------
function makeCanvas(w, h) {
  return { w, h, px: Buffer.alloc(w * h * 4) };
}
function setPx(c, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= c.w || y >= c.h) return;
  const i = (y * c.w + x) * 4;
  c.px[i] = r; c.px[i+1] = g; c.px[i+2] = b; c.px[i+3] = a;
}
// Alpha-blend a pixel on top of existing content (premultiplied-ish).
function blendPx(c, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= c.w || y >= c.h) return;
  if (a === 255) { return setPx(c, x, y, r, g, b, 255); }
  const i = (y * c.w + x) * 4;
  const da = c.px[i+3];
  const sa = a / 255;
  const out_a = sa + (da/255) * (1 - sa);
  if (out_a <= 0) return;
  c.px[i  ] = Math.round((r*sa + c.px[i  ]*(da/255)*(1-sa)) / out_a);
  c.px[i+1] = Math.round((g*sa + c.px[i+1]*(da/255)*(1-sa)) / out_a);
  c.px[i+2] = Math.round((b*sa + c.px[i+2]*(da/255)*(1-sa)) / out_a);
  c.px[i+3] = Math.round(out_a * 255);
}
function fillRect(c, x, y, w, h, r, g, b, a = 255) {
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) setPx(c, x+i, y+j, r, g, b, a);
}
function strokeRect(c, x, y, w, h, r, g, b, a = 255) {
  for (let i = 0; i < w; i++) { setPx(c, x+i, y, r, g, b, a); setPx(c, x+i, y+h-1, r, g, b, a); }
  for (let j = 0; j < h; j++) { setPx(c, x, y+j, r, g, b, a); setPx(c, x+w-1, y+j, r, g, b, a); }
}
function fillCircle(c, cx, cy, rad, r, g, b, a = 255) {
  for (let j = -rad; j <= rad; j++) for (let i = -rad; i <= rad; i++) {
    if (i*i + j*j <= rad*rad) setPx(c, cx+i, cy+j, r, g, b, a);
  }
}
// Anti-aliased filled disc: pixels on the rim get partial alpha based on
// distance to centre. Looks much smoother than the integer-radius version.
function softCircle(c, cx, cy, rad, r, g, b, a = 255) {
  const irad = Math.ceil(rad) + 1;
  for (let j = -irad; j <= irad; j++) {
    for (let i = -irad; i <= irad; i++) {
      const d = Math.sqrt(i*i + j*j);
      if (d > rad + 1) continue;
      const t = Math.max(0, Math.min(1, rad + 0.5 - d));
      blendPx(c, cx+i, cy+j, r, g, b, Math.round(a * t));
    }
  }
}
// Bevel: light edge on top/left, shadow on bottom/right of a rect.
function bevel(c, x, y, w, h, light = [255,255,255,90], shadow = [0,0,0,110]) {
  for (let i = 0; i < w; i++) { blendPx(c, x+i, y, ...light); blendPx(c, x+i, y+h-1, ...shadow); }
  for (let j = 0; j < h; j++) { blendPx(c, x, y+j, ...light); blendPx(c, x+w-1, y+j, ...shadow); }
}
// Linear vertical gradient inside [x,y,w,h]: from rgb0 (top) to rgb1 (bottom).
function vGradient(c, x, y, w, h, rgb0, rgb1) {
  for (let j = 0; j < h; j++) {
    const t = j / Math.max(1, h - 1);
    const r = Math.round(rgb0[0] + (rgb1[0] - rgb0[0]) * t);
    const g = Math.round(rgb0[1] + (rgb1[1] - rgb0[1]) * t);
    const b = Math.round(rgb0[2] + (rgb1[2] - rgb0[2]) * t);
    for (let i = 0; i < w; i++) setPx(c, x+i, y+j, r, g, b, 255);
  }
}
// Radial gradient inside a disc — inner colour at centre, outer at rad.
function radial(c, cx, cy, rad, rgb0, rgb1) {
  const irad = Math.ceil(rad);
  for (let j = -irad; j <= irad; j++) {
    for (let i = -irad; i <= irad; i++) {
      const d = Math.sqrt(i*i + j*j);
      if (d > rad + 0.5) continue;
      const t = Math.min(1, d / rad);
      const r = Math.round(rgb0[0] + (rgb1[0] - rgb0[0]) * t);
      const g = Math.round(rgb0[1] + (rgb1[1] - rgb0[1]) * t);
      const b = Math.round(rgb0[2] + (rgb1[2] - rgb0[2]) * t);
      const a = Math.round(255 * Math.max(0, Math.min(1, rad + 0.5 - d)));
      blendPx(c, cx+i, cy+j, r, g, b, a);
    }
  }
}
// Rounded-rect (axis-aligned) fill — used as pickup background.
function roundedRect(c, x, y, w, h, rad, r, g, b, a = 255) {
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      // Distance to nearest corner — inside if dx<=rad && dy<=rad → corner test.
      const dx = Math.min(i, w - 1 - i);
      const dy = Math.min(j, h - 1 - j);
      if (dx < rad && dy < rad) {
        const ex = rad - dx, ey = rad - dy;
        const d = Math.sqrt(ex*ex + ey*ey);
        const t = Math.max(0, Math.min(1, rad - d + 0.5));
        blendPx(c, x+i, y+j, r, g, b, Math.round(a * t));
      } else {
        setPx(c, x+i, y+j, r, g, b, a);
      }
    }
  }
}

// ---------- Sprite generation ----------
// Sprite-source resolution. We render at the logical 16-tile size in-game,
// but the atlas itself is drawn at 2x (32 px) so the art reads as shaded
// pixel art rather than blocky 8-bit. atlas.js slices at this stride.
const T = 32;

// 32x32 tiles in a 4x4 grid = 128x128 atlas.
//
// Layout: rows are tile kinds, columns are per-cell variants. world.js picks
// a variant per cell via a stable hash of (tx, ty, seed) so the in-game arena
// looks varied (different brick weaves, different floor wear, different wall
// constructions side by side) without flickering between STATE deltas.
//
//   row 0  EMPTY  (ground floor): smooth · cracked · cobble · checker
//   row 1  WALL   (unbreakable):  riveted-plate · stonework · hex-panel · pillar
//   row 2  BRICK  (breakable):    staggered · single-cracked · stacked · crate
//   row 3  RUBBLE (broken brick): chunky · scattered · smouldering · ashen
function makeTiles() {
  const C = 4, R = 4;
  const c = makeCanvas(T*C, T*R);

  // Drawing helpers expressed as functions of an origin so each variant
  // can target its own (col, row) cell without copy-pasting offsets.
  const at = (col, row) => ({ ox: col * T, oy: row * T });

  // ============================================================
  // Row 0 — EMPTY (ground)
  // ============================================================
  // v0: smooth dark stone — the original "diamond dots" floor.
  {
    const { ox, oy } = at(0, 0);
    vGradient(c, ox, oy, T, T, [34, 32, 40], [26, 24, 32]);
    for (let j = 0; j < T; j += 4) for (let i = 0; i < T; i += 4) {
      const off = ((j >> 2) & 1) ? 2 : 0;
      blendPx(c, ox + i + off, oy + j + 2, 60, 58, 70, 120);
    }
    bevel(c, ox, oy, T, T, [80, 80, 100, 30], [0, 0, 0, 60]);
  }
  // v1: cracked stone — two diagonal hairline cracks.
  {
    const { ox, oy } = at(1, 0);
    vGradient(c, ox, oy, T, T, [38, 36, 44], [24, 22, 30]);
    // base speckle
    for (let n = 0; n < 30; n++) {
      const sx = (n * 17) % T, sy = (n * 11) % T;
      blendPx(c, ox + sx, oy + sy, 80, 78, 92, 60);
    }
    // crack 1: top-left → bottom-right
    for (let i = 4; i < T - 4; i++) {
      const j = (i * 0.65) | 0;
      blendPx(c, ox + i, oy + 4 + j, 10, 8, 14, 180);
      blendPx(c, ox + i, oy + 5 + j, 25, 22, 32, 120);
    }
    // crack 2: shorter branch
    for (let i = 10; i < 22; i++) {
      const j = ((i - 10) * 0.4) | 0;
      blendPx(c, ox + i, oy + 22 - j, 10, 8, 14, 160);
    }
    bevel(c, ox, oy, T, T, [80, 80, 100, 30], [0, 0, 0, 60]);
  }
  // v2: cobble — irregular pebbles packed.
  {
    const { ox, oy } = at(2, 0);
    vGradient(c, ox, oy, T, T, [32, 30, 38], [22, 20, 28]);
    const pebbles = [
      [3, 3, 7], [12, 4, 6], [22, 3, 8], [5, 12, 6], [14, 13, 7],
      [24, 14, 6], [4, 22, 7], [13, 23, 6], [22, 23, 7], [27, 26, 4],
    ];
    for (const [px, py, pr] of pebbles) {
      softCircle(c, ox + px, oy + py, pr * 0.5, 78, 76, 88);
      softCircle(c, ox + px - 1, oy + py - 1, pr * 0.3, 130, 128, 142);
    }
    bevel(c, ox, oy, T, T, [80, 80, 100, 30], [0, 0, 0, 60]);
  }
  // v3: checker — alternating 8px tiles, subtle.
  {
    const { ox, oy } = at(3, 0);
    vGradient(c, ox, oy, T, T, [34, 32, 40], [26, 24, 32]);
    for (let j = 0; j < T; j += 8) for (let i = 0; i < T; i += 8) {
      const dark = (((i >> 3) + (j >> 3)) & 1) === 0;
      const col = dark ? [44, 42, 52] : [28, 26, 34];
      fillRect(c, ox + i + 1, oy + j + 1, 6, 6, col[0], col[1], col[2], 255);
      bevel(c, ox + i + 1, oy + j + 1, 6, 6, [255, 255, 255, 25], [0, 0, 0, 40]);
    }
    bevel(c, ox, oy, T, T, [80, 80, 100, 30], [0, 0, 0, 60]);
  }

  // ============================================================
  // Row 1 — WALL (unbreakable)
  // ============================================================
  // v0: riveted metallic plate — the original.
  {
    const { ox, oy } = at(0, 1);
    vGradient(c, ox, oy, T, T, [150, 152, 168], [96, 98, 116]);
    bevel(c, ox, oy, T, T, [255, 255, 255, 140], [0, 0, 0, 160]);
    strokeRect(c, ox + 3, oy + 3, T - 6, T - 6, 70, 72, 90, 120);
    for (const [rx, ry] of [[6, 6], [T-7, 6], [6, T-7], [T-7, T-7]]) {
      softCircle(c, ox+rx, oy+ry, 2.2, 60, 62, 78);
      softCircle(c, ox+rx-1, oy+ry-1, 1.1, 220, 222, 235);
    }
    for (let i = 0; i < T - 8; i++) blendPx(c, ox + 4 + i, oy + 5, 255, 255, 255, 35);
  }
  // v1: stonework — large mortared blocks (2 rows × 3 stones offset).
  {
    const { ox, oy } = at(1, 1);
    fillRect(c, ox, oy, T, T, 40, 38, 50);  // mortar
    const stones = [
      { x: 1,  y: 1,  w: 14, h: 14 },
      { x: 17, y: 1,  w: 14, h: 14 },
      { x: 1,  y: 17, w: 9,  h: 14 },
      { x: 12, y: 17, w: 14, h: 14 },
      { x: 28, y: 17, w: 3,  h: 14 },
    ];
    for (const s of stones) {
      vGradient(c, ox + s.x, oy + s.y, s.w, s.h, [140, 140, 156], [88, 88, 106]);
      bevel(c, ox + s.x, oy + s.y, s.w, s.h, [255, 255, 255, 130], [0, 0, 0, 150]);
    }
    bevel(c, ox, oy, T, T, [255, 255, 255, 60], [0, 0, 0, 120]);
  }
  // v2: hex panel — octagonal inset on plate.
  {
    const { ox, oy } = at(2, 1);
    vGradient(c, ox, oy, T, T, [140, 142, 158], [88, 90, 108]);
    bevel(c, ox, oy, T, T, [255, 255, 255, 130], [0, 0, 0, 160]);
    // hex outline
    const cx = ox + T/2, cy = oy + T/2, r = 11;
    for (let a = 0; a < 6; a++) {
      const a0 = (a / 6) * Math.PI * 2, a1 = ((a + 1) / 6) * Math.PI * 2;
      const x0 = cx + Math.cos(a0) * r, y0 = cy + Math.sin(a0) * r;
      const x1 = cx + Math.cos(a1) * r, y1 = cy + Math.sin(a1) * r;
      // simple line via DDA
      const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) | 0;
      for (let s = 0; s <= steps; s++) {
        const t = steps ? s / steps : 0;
        const xi = (x0 + (x1 - x0) * t) | 0;
        const yi = (y0 + (y1 - y0) * t) | 0;
        blendPx(c, xi, yi, 40, 42, 60, 200);
        blendPx(c, xi, yi + 1, 240, 240, 250, 90);
      }
    }
    softCircle(c, cx, cy, 2, 220, 222, 235);
  }
  // v3: pillar — vertical highlight stripe, rounded edges.
  {
    const { ox, oy } = at(3, 1);
    vGradient(c, ox, oy, T, T, [60, 60, 78], [40, 40, 56]);
    // central pillar shaft
    vGradient(c, ox + 6, oy, 20, T, [180, 180, 200], [120, 120, 140]);
    // bright central highlight
    for (let j = 0; j < T; j++) blendPx(c, ox + 13, oy + j, 255, 255, 255, 90);
    for (let j = 0; j < T; j++) blendPx(c, ox + 14, oy + j, 255, 255, 255, 60);
    // capital + base bands
    fillRect(c, ox + 4, oy, T - 8, 3, 70, 72, 90, 255);
    fillRect(c, ox + 4, oy + T - 3, T - 8, 3, 70, 72, 90, 255);
    bevel(c, ox + 4, oy, T - 8, 3, [255, 255, 255, 120], [0, 0, 0, 80]);
    bevel(c, ox + 4, oy + T - 3, T - 8, 3, [255, 255, 255, 120], [0, 0, 0, 80]);
    bevel(c, ox, oy, T, T, [255, 255, 255, 80], [0, 0, 0, 140]);
  }

  // ============================================================
  // Row 2 — BRICK (breakable)
  // ============================================================
  // v0: classic staggered red brick wall — the original.
  {
    const { ox, oy } = at(0, 2);
    fillRect(c, ox, oy, T, T, 60, 30, 18);
    const rows = [
      { y: 1,  h: 7,  off: 0 },
      { y: 9,  h: 7,  off: 8 },
      { y: 17, h: 7,  off: 0 },
      { y: 25, h: 6,  off: 8 },
    ];
    for (const row of rows) {
      for (let bx = -16 + row.off; bx < T; bx += 16) {
        const x0 = ox + bx + 1, w = 14;
        if (x0 + w > ox + T) continue;
        vGradient(c, x0, oy + row.y, w, row.h, [210, 110, 60], [170, 70, 35]);
        bevel(c, x0, oy + row.y, w, row.h, [255, 200, 150, 120], [40, 12, 6, 120]);
        blendPx(c, x0 + 3, oy + row.y + 2, 120, 50, 25, 130);
        blendPx(c, x0 + 9, oy + row.y + 4, 120, 50, 25, 100);
      }
    }
  }
  // v1: single large cracked brick.
  {
    const { ox, oy } = at(1, 2);
    fillRect(c, ox, oy, T, T, 50, 24, 14);
    vGradient(c, ox + 2, oy + 2, T - 4, T - 4, [210, 110, 60], [160, 65, 30]);
    bevel(c, ox + 2, oy + 2, T - 4, T - 4, [255, 200, 150, 150], [40, 12, 6, 160]);
    // fracture line — jagged across the face
    const pts = [[5, 8], [10, 14], [16, 12], [22, 17], [27, 20]];
    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
      const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const xi = ox + ((x0 + (x1 - x0) * t) | 0);
        const yi = oy + ((y0 + (y1 - y0) * t) | 0);
        blendPx(c, xi, yi, 40, 18, 8, 220);
        blendPx(c, xi, yi + 1, 80, 36, 16, 120);
      }
    }
    // a chip out of the corner
    fillRect(c, ox + T - 6, oy + T - 6, 4, 4, 70, 30, 18, 255);
  }
  // v2: stacked headers — small bricks in tight rows, no offset.
  {
    const { ox, oy } = at(2, 2);
    fillRect(c, ox, oy, T, T, 55, 26, 16);
    for (let j = 1; j < T - 1; j += 6) {
      for (let i = 1; i < T - 1; i += 6) {
        vGradient(c, ox + i, oy + j, 5, 5, [220, 120, 70], [170, 75, 38]);
        bevel(c, ox + i, oy + j, 5, 5, [255, 200, 150, 130], [40, 12, 6, 110]);
      }
    }
  }
  // v3: crate — wood plank with iron bands. Reads as "destructible".
  {
    const { ox, oy } = at(3, 2);
    vGradient(c, ox, oy, T, T, [150, 100, 60], [110, 70, 40]);
    // plank lines (horizontal grain)
    for (let j = 4; j < T; j += 8) {
      for (let i = 0; i < T; i++) blendPx(c, ox + i, oy + j, 60, 40, 20, 130);
    }
    // vertical board separator
    for (let j = 0; j < T; j++) blendPx(c, ox + T/2, oy + j, 60, 40, 20, 140);
    // iron bands top and bottom
    fillRect(c, ox, oy, T, 3, 70, 70, 80);
    fillRect(c, ox, oy + T - 3, T, 3, 70, 70, 80);
    bevel(c, ox, oy, T, 3, [200, 200, 210, 160], [0, 0, 0, 140]);
    bevel(c, ox, oy + T - 3, T, 3, [200, 200, 210, 160], [0, 0, 0, 140]);
    // corner rivets
    for (const [rx, ry] of [[3, 1], [T-4, 1], [3, T-2], [T-4, T-2]]) {
      softCircle(c, ox+rx, oy+ry, 1.4, 30, 30, 40);
    }
    bevel(c, ox, oy, T, T, [255, 220, 180, 100], [0, 0, 0, 120]);
  }

  // ============================================================
  // Row 3 — RUBBLE (post-brick)
  // ============================================================
  // v0: chunky — the original cracked-brick remains.
  {
    const { ox, oy } = at(0, 3);
    vGradient(c, ox, oy, T, T, [70, 50, 38], [40, 28, 20]);
    radial(c, ox + T/2, oy + T/2, 12, [10, 6, 4], [50, 32, 20]);
    const chunks = [[5, 5, 6, 5], [22, 4, 7, 4], [3, 22, 8, 6], [22, 23, 6, 5], [13, 25, 6, 4], [25, 14, 4, 5]];
    for (const [x, y, w, h] of chunks) {
      vGradient(c, ox + x, oy + y, w, h, [200, 100, 55], [120, 50, 25]);
      bevel(c, ox + x, oy + y, w, h, [255, 200, 150, 130], [30, 10, 5, 160]);
    }
    bevel(c, ox, oy, T, T, [0,0,0,0], [0, 0, 0, 100]);
  }
  // v1: scattered — many small fragments around a shallow pit.
  {
    const { ox, oy } = at(1, 3);
    vGradient(c, ox, oy, T, T, [62, 44, 32], [36, 24, 18]);
    radial(c, ox + 14, oy + 16, 9, [16, 10, 6], [50, 30, 20]);
    const frags = [];
    for (let n = 0; n < 14; n++) {
      const fx = (n * 13 + 3) % (T - 4) + 2;
      const fy = (n * 19 + 5) % (T - 4) + 2;
      frags.push([fx, fy, 2 + (n & 1), 2 + ((n >> 1) & 1)]);
    }
    for (const [x, y, w, h] of frags) {
      vGradient(c, ox + x, oy + y, w, h, [210, 110, 60], [140, 60, 30]);
      bevel(c, ox + x, oy + y, w, h, [255, 200, 150, 120], [30, 10, 5, 150]);
    }
    bevel(c, ox, oy, T, T, [0,0,0,0], [0, 0, 0, 100]);
  }
  // v2: smouldering — embers on dark debris.
  {
    const { ox, oy } = at(2, 3);
    vGradient(c, ox, oy, T, T, [50, 30, 22], [24, 14, 10]);
    radial(c, ox + T/2, oy + T/2, 13, [8, 4, 2], [40, 20, 12]);
    // chunks
    const chunks = [[6, 6, 6, 4], [20, 7, 6, 5], [4, 20, 7, 5], [21, 22, 7, 5]];
    for (const [x, y, w, h] of chunks) {
      vGradient(c, ox + x, oy + y, w, h, [110, 60, 30], [60, 28, 14]);
      bevel(c, ox + x, oy + y, w, h, [180, 110, 60, 120], [20, 8, 4, 160]);
    }
    // ember glow dots
    for (const [px, py, rr] of [[10, 14, 2], [18, 11, 1.5], [14, 22, 1.8], [22, 18, 1.5]]) {
      softCircle(c, ox + px, oy + py, rr + 1, 60, 24, 8);
      softCircle(c, ox + px, oy + py, rr, 255, 180, 60);
      softCircle(c, ox + px, oy + py, rr * 0.5, 255, 240, 200);
    }
    bevel(c, ox, oy, T, T, [0,0,0,0], [0, 0, 0, 100]);
  }
  // v3: ashen — bleached debris on grey ash.
  {
    const { ox, oy } = at(3, 3);
    vGradient(c, ox, oy, T, T, [90, 84, 80], [60, 56, 52]);
    // a few light chunks
    const chunks = [[5, 6, 8, 6], [18, 5, 7, 5], [4, 20, 7, 6], [20, 21, 8, 5]];
    for (const [x, y, w, h] of chunks) {
      vGradient(c, ox + x, oy + y, w, h, [180, 170, 162], [120, 112, 104]);
      bevel(c, ox + x, oy + y, w, h, [255, 250, 240, 130], [40, 36, 32, 150]);
    }
    // ash specks
    for (let n = 0; n < 25; n++) {
      const sx = (n * 13) % T, sy = (n * 11 + 3) % T;
      blendPx(c, ox + sx, oy + sy, 255, 250, 240, 80);
    }
    bevel(c, ox, oy, T, T, [0,0,0,0], [0, 0, 0, 80]);
  }

  return encodePNG(c.w, c.h, c.px);
}

// Players: 8 colors x 4 directions, 32x32 each -> 128x256 atlas (4 cols x 8 rows)
function makePlayers() {
  const C = 4, R = 8;
  const c = makeCanvas(T*C, T*R);
  const colors = [
    [220, 60, 60],   // red
    [60, 130, 230],  // blue
    [80, 200, 90],   // green
    [240, 210, 70],  // yellow
    [200, 80, 200],  // magenta
    [70, 210, 210],  // cyan
    [240, 150, 50],  // orange
    [220, 220, 230], // white
  ];
  const mix = (a, b, t) => Math.round(a + (b - a) * t);
  for (let p = 0; p < 8; p++) {
    const [r, g, b] = colors[p];
    const dark  = [mix(r, 0, 0.55), mix(g, 0, 0.55), mix(b, 0, 0.55)];
    const light = [mix(r, 255, 0.45), mix(g, 255, 0.45), mix(b, 255, 0.45)];
    for (let d = 0; d < 4; d++) {
      const ox = d * T, oy = p * T;
      const cx = ox + 16, cy = oy + 18;
      // soft drop shadow under feet
      softCircle(c, cx, oy + 29, 6.5, 0, 0, 0, 110);
      // legs/boots
      fillRect(c, cx - 5, oy + 24, 4, 4, dark[0], dark[1], dark[2]);
      fillRect(c, cx + 1, oy + 24, 4, 4, dark[0], dark[1], dark[2]);
      blendPx(c, cx - 4, oy + 24, 255, 255, 255, 80);
      blendPx(c, cx + 2, oy + 24, 255, 255, 255, 80);
      // body (round-ish torso with vertical highlight)
      radial(c, cx, cy + 1, 7.5, light, dark);
      radial(c, cx, cy + 1, 6.5, [r, g, b], dark);
      // belt
      fillRect(c, cx - 6, oy + 22, 12, 2, dark[0], dark[1], dark[2]);
      blendPx(c, cx, oy + 23, 255, 230, 100, 200); // buckle
      // head (skin)
      radial(c, cx, oy + 10, 5.5, [255, 220, 180], [200, 160, 130]);
      // helmet (colored cap) over the top of the head
      for (let j = -6; j <= 0; j++) {
        for (let i = -7; i <= 7; i++) {
          if (i*i + j*j*1.4 <= 30) {
            const tt = Math.max(0, (j + 6) / 6); // top → bottom factor
            const rr = mix(light[0], r, tt);
            const gg = mix(light[1], g, tt);
            const bb = mix(light[2], b, tt);
            blendPx(c, cx + i, oy + 9 + j, rr, gg, bb, 255);
          }
        }
      }
      // helmet rim shadow
      for (let i = -7; i <= 7; i++) blendPx(c, cx + i, oy + 9, 0, 0, 0, 90);
      // helmet emblem dot
      blendPx(c, cx, oy + 6, 255, 255, 255, 200);
      // eyes — position shifts by direction
      const eyeOff = [
        { lx: -3, ly: 12, rx: 3, ry: 12 }, // 0 up   — eyes high
        { lx: -3, ly: 14, rx: 3, ry: 14 }, // 1 down — eyes normal
        { lx: -4, ly: 13, rx: 1, ry: 13 }, // 2 left
        { lx: -1, ly: 13, rx: 4, ry: 13 }, // 3 right
      ][d];
      // white-of-eye
      softCircle(c, cx + eyeOff.lx, oy + eyeOff.ly, 1.7, 255, 255, 255);
      softCircle(c, cx + eyeOff.rx, oy + eyeOff.ry, 1.7, 255, 255, 255);
      // pupil
      setPx(c, cx + eyeOff.lx, oy + eyeOff.ly, 20, 20, 30);
      setPx(c, cx + eyeOff.rx, oy + eyeOff.ry, 20, 20, 30);
      // arms peeking out from torso
      fillRect(c, cx - 8, cy, 2, 6, dark[0], dark[1], dark[2]);
      fillRect(c, cx + 6, cy, 2, 6, dark[0], dark[1], dark[2]);
    }
  }
  return encodePNG(c.w, c.h, c.px);
}

// Bomb: 4-frame atlas (32x32 each), 128x32 — pulsing sphere with growing spark.
function makeBomb() {
  const frames = 4;
  const c = makeCanvas(T*frames, T);
  for (let f = 0; f < frames; f++) {
    const ox = f * T;
    const cx = ox + 16, cy = 19;
    const pulse = f * 0.4; // body grows ~1 px per frame
    // shadow on the ground
    softCircle(c, cx, cy + 11, 8, 0, 0, 0, 130);
    // body — dark sphere with radial highlight
    radial(c, cx, cy, 10 + pulse, [60, 60, 70], [10, 10, 16]);
    // glossy highlight crescent (upper-left)
    softCircle(c, cx - 4, cy - 4, 3.2, 255, 255, 255, 220);
    softCircle(c, cx - 3, cy - 3, 1.8, 255, 255, 255, 255);
    // fuse stem
    fillRect(c, cx, cy - 12, 2, 4, 110, 80, 50);
    blendPx(c, cx, cy - 12, 60, 40, 25, 200);
    blendPx(c, cx + 1, cy - 11, 200, 160, 110, 220);
    // spark — brighter and bigger across frames
    const sparkR = 1.5 + f * 0.8;
    const sparkInner = [
      [255, 220, 120],
      [255, 240, 160],
      [255, 200, 80],
      [255, 250, 220],
    ][f];
    const sparkOuter = [
      [200, 100, 30, 220],
      [240, 160, 60, 220],
      [255, 80, 30, 240],
      [255, 200, 100, 255],
    ][f];
    softCircle(c, cx + 1, cy - 14, sparkR + 1.5, sparkOuter[0], sparkOuter[1], sparkOuter[2], sparkOuter[3]);
    softCircle(c, cx + 1, cy - 14, sparkR, sparkInner[0], sparkInner[1], sparkInner[2], 255);
    // ember bits flying off
    if (f >= 2) {
      blendPx(c, cx + 3, cy - 16, 255, 200, 100, 220);
      blendPx(c, cx - 1, cy - 17, 255, 220, 140, 200);
    }
  }
  return encodePNG(c.w, c.h, c.px);
}

// Explosion: 5 radial-fireball frames at 32x32 -> 160x32 atlas.
function makeExplosion() {
  const frames = 5;
  const c = makeCanvas(T*frames, T);
  const cy = 16;
  // frame 0: tiny white-hot core
  {
    const ox = 0, cx = ox + 16;
    softCircle(c, cx, cy, 4, 255, 240, 200, 220);
    softCircle(c, cx, cy, 2.2, 255, 255, 255);
  }
  // frame 1: yellow + orange ring expanding
  {
    const ox = T, cx = ox + 16;
    radial(c, cx, cy, 12, [255, 220, 120], [255, 110, 30]);
    softCircle(c, cx, cy, 6, 255, 240, 200);
    softCircle(c, cx, cy, 3, 255, 255, 255);
  }
  // frame 2: large orange ball with red edge
  {
    const ox = 2*T, cx = ox + 16;
    radial(c, cx, cy, 15, [255, 180, 80], [180, 50, 20]);
    softCircle(c, cx, cy, 9, 255, 220, 140);
    softCircle(c, cx, cy, 4, 255, 255, 240);
    // a few licks of flame
    softCircle(c, cx - 10, cy - 3, 3, 255, 160, 60, 220);
    softCircle(c, cx + 10, cy + 4, 3, 255, 160, 60, 220);
  }
  // frame 3: fading orange + dark smoke ring
  {
    const ox = 3*T, cx = ox + 16;
    radial(c, cx, cy, 14, [180, 100, 60, 220], [40, 30, 30, 60]);
    softCircle(c, cx, cy, 9, 220, 140, 60, 180);
    softCircle(c, cx - 6, cy - 4, 3.5, 80, 70, 70, 170);
    softCircle(c, cx + 7, cy + 3, 3.0, 80, 70, 70, 170);
  }
  // frame 4: dispersed dark smoke puffs
  {
    const ox = 4*T;
    for (const [dx, dy, rr, aa] of [[12, 14, 5, 150], [20, 18, 4, 140], [16, 9, 3.5, 130], [10, 20, 3, 120], [22, 11, 3, 120]]) {
      radial(c, ox + dx, dy, rr, [110, 100, 100, aa], [40, 38, 42, 0]);
    }
  }
  return encodePNG(c.w, c.h, c.px);
}

// Pickups: 10 kinds at 32x32 each = 320x32 atlas. Index matches PICKUP enum.
// Order: NONE, FIRE, BOMB, SPEED, KICK, PUNCH, GHOST, SHIELD, LINE_BOMB, DASH.
function makePickup() {
  const n = 10;
  const c = makeCanvas(T*n, T);
  // Accent colour + draw function per pickup.
  const items = [
    { col: [60, 60, 70], draw: () => {} },                                              // 0 NONE — blank slot
    { col: [220, 70, 40],  draw: drawFire },     // 1 FIRE
    { col: [40, 40, 50],   draw: drawBomb },     // 2 BOMB
    { col: [255, 220, 60], draw: drawSpeed },    // 3 SPEED
    { col: [180, 110, 60], draw: drawKick },     // 4 KICK
    { col: [220, 140, 80], draw: drawPunch },    // 5 PUNCH
    { col: [230, 230, 240], draw: drawGhost },   // 6 GHOST
    { col: [80, 160, 230], draw: drawShield },   // 7 SHIELD
    { col: [60, 60, 80],   draw: drawLine },     // 8 LINE_BOMB
    { col: [120, 200, 255], draw: drawDash },    // 9 DASH
  ];
  for (let i = 0; i < n; i++) {
    const ox = i * T;
    const accent = items[i].col;
    if (i === 0) {
      // NONE — completely transparent.
      continue;
    }
    // background rounded square
    const bg0 = [Math.round(accent[0]*0.45 + 30), Math.round(accent[1]*0.45 + 30), Math.round(accent[2]*0.45 + 30)];
    const bg1 = [Math.round(accent[0]*0.25 + 12), Math.round(accent[1]*0.25 + 12), Math.round(accent[2]*0.25 + 12)];
    // Fill rounded rect with a vertical gradient (manual: stamp gradient then mask edges).
    for (let j = 0; j < T; j++) {
      const tt = j / (T - 1);
      const r = Math.round(bg0[0] + (bg1[0] - bg0[0]) * tt);
      const g = Math.round(bg0[1] + (bg1[1] - bg0[1]) * tt);
      const b = Math.round(bg0[2] + (bg1[2] - bg0[2]) * tt);
      for (let i2 = 0; i2 < T; i2++) {
        const dx = Math.min(i2, T - 1 - i2);
        const dy = Math.min(j, T - 1 - j);
        const rad = 5;
        if (dx < rad && dy < rad) {
          const ex = rad - dx, ey = rad - dy;
          const d = Math.sqrt(ex*ex + ey*ey);
          const tm = Math.max(0, Math.min(1, rad - d + 0.5));
          blendPx(c, ox + i2, j, r, g, b, Math.round(255 * tm));
        } else {
          setPx(c, ox + i2, j, r, g, b, 255);
        }
      }
    }
    // bevel for the rounded square
    bevel(c, ox + 1, 1, T - 2, T - 2, [255, 255, 255, 80], [0, 0, 0, 120]);
    // accent glow behind icon
    radial(c, ox + 16, 17, 11, [accent[0], accent[1], accent[2], 180], [accent[0], accent[1], accent[2], 0]);
    items[i].draw(c, ox + 16, 16, accent);
  }
  return encodePNG(c.w, c.h, c.px);

  // --- per-pickup icon drawers (origin at sprite centre) -----------------
  function drawFire(c, cx, cy) {
    // flame: base wide, tip narrow
    radial(c, cx, cy + 4, 7, [255, 220, 120], [220, 60, 20]);
    radial(c, cx, cy + 1, 5, [255, 240, 160], [255, 140, 50]);
    softCircle(c, cx, cy - 4, 3, 255, 255, 200);
    // inner core
    softCircle(c, cx, cy + 2, 2, 255, 255, 255);
  }
  function drawBomb(c, cx, cy) {
    softCircle(c, cx, cy + 9, 6, 0, 0, 0, 130);
    radial(c, cx, cy + 2, 7, [70, 70, 80], [15, 15, 22]);
    softCircle(c, cx - 2, cy - 1, 1.6, 255, 255, 255, 230);
    // fuse + spark
    fillRect(c, cx, cy - 7, 1, 4, 110, 80, 50);
    softCircle(c, cx + 1, cy - 9, 2, 255, 200, 80);
    softCircle(c, cx + 1, cy - 9, 1, 255, 255, 240);
  }
  function drawSpeed(c, cx, cy, accent) {
    // lightning bolt — two trapezoids
    const bolt = [
      [cx-2, cy-9], [cx+4, cy-9], [cx+1, cy-1], [cx+5, cy-1],
      [cx-2, cy+9], [cx, cy+1],   [cx-3, cy+1], [cx-2, cy-9],
    ];
    fillPolygon(c, bolt, 255, 240, 80);
    strokePolygon(c, bolt, 100, 70, 0);
  }
  function drawKick(c, cx, cy) {
    // boot: rectangle + toe cap
    fillRect(c, cx - 6, cy - 1, 10, 6, 110, 70, 40);
    fillRect(c, cx + 3, cy - 4, 4, 9, 130, 90, 50);
    bevel(c, cx - 6, cy - 1, 10, 6, [255, 220, 180, 130], [40, 20, 10, 160]);
    bevel(c, cx + 3, cy - 4, 4, 9, [255, 220, 180, 130], [40, 20, 10, 160]);
    // sole
    fillRect(c, cx - 6, cy + 5, 13, 2, 30, 20, 10);
    // motion lines behind
    for (let i = 0; i < 4; i++) blendPx(c, cx - 9 - i, cy + 1, 255, 255, 255, 180 - i*30);
  }
  function drawPunch(c, cx, cy, accent) {
    // fist: a rounded blob with knuckle bumps
    radial(c, cx, cy, 8, [255, 220, 170], [180, 110, 70]);
    for (let i = -3; i <= 3; i += 2) softCircle(c, cx + i, cy - 4, 2, 255, 220, 170);
    // wrist band in accent colour
    fillRect(c, cx - 7, cy + 5, 14, 3, accent[0], accent[1], accent[2]);
    bevel(c, cx - 7, cy + 5, 14, 3, [255, 255, 255, 120], [0, 0, 0, 140]);
  }
  function drawGhost(c, cx, cy) {
    // ghost body — half disc top + wavy bottom
    radial(c, cx, cy - 1, 8, [255, 255, 255], [200, 200, 220]);
    fillRect(c, cx - 8, cy - 1, 17, 7, 240, 240, 250);
    // wavy bottom edge
    for (let i = -8; i <= 8; i++) {
      const wave = Math.round(Math.sin((i + 8) * 0.9) * 2);
      for (let j = 6; j < 10 + wave; j++) setPx(c, cx + i, cy + j, 240, 240, 250);
    }
    // eyes
    setPx(c, cx - 3, cy - 1, 30, 30, 60);
    setPx(c, cx + 3, cy - 1, 30, 30, 60);
    setPx(c, cx - 3, cy, 30, 30, 60);
    setPx(c, cx + 3, cy, 30, 30, 60);
  }
  function drawShield(c, cx, cy, accent) {
    // round shield with cross
    radial(c, cx, cy, 9, [Math.min(255,accent[0]+40), Math.min(255,accent[1]+40), Math.min(255,accent[2]+40)], [Math.max(0,accent[0]-50), Math.max(0,accent[1]-50), Math.max(0,accent[2]-50)]);
    for (let r = 9; r >= 7; r--) {
      const rim = 220;
      for (let a = 0; a < 360; a += 6) {
        const x = Math.round(cx + r * Math.cos(a * Math.PI / 180));
        const y = Math.round(cy + r * Math.sin(a * Math.PI / 180));
        blendPx(c, x, y, rim, rim, 230, 200);
      }
    }
    // cross
    fillRect(c, cx - 1, cy - 5, 2, 11, 255, 255, 255);
    fillRect(c, cx - 5, cy - 1, 11, 2, 255, 255, 255);
  }
  function drawLine(c, cx, cy) {
    // three small bombs in a horizontal row
    for (const dx of [-8, 0, 8]) {
      softCircle(c, cx + dx, cy + 4, 3.5, 20, 20, 30);
      radial(c, cx + dx, cy + 1, 3.5, [80, 80, 90], [10, 10, 16]);
      blendPx(c, cx + dx - 1, cy, 255, 255, 255, 220);
      // tiny spark
      blendPx(c, cx + dx + 1, cy - 4, 255, 200, 80, 220);
    }
  }
  function drawDash(c, cx, cy, accent) {
    // arrow with motion lines pointing right
    const arrow = [
      [cx-6, cy-3], [cx+2, cy-3], [cx+2, cy-6],
      [cx+8, cy], [cx+2, cy+6], [cx+2, cy+3], [cx-6, cy+3], [cx-6, cy-3],
    ];
    fillPolygon(c, arrow, accent[0], accent[1], accent[2]);
    strokePolygon(c, arrow, 20, 60, 100);
    // motion streaks behind
    for (let i = 0; i < 4; i++) {
      const a = 200 - i*40;
      fillRect(c, cx - 12 - i*2, cy - 2, 3, 1, 255, 255, 255, a);
      fillRect(c, cx - 12 - i*2, cy + 1, 3, 1, 255, 255, 255, a);
    }
  }
}

// Polygon helpers used by pickup icons.
function fillPolygon(c, pts, r, g, b, a = 255) {
  // axis-aligned scanline fill
  let minY = Infinity, maxY = -Infinity;
  for (const [, y] of pts) { if (y < minY) minY = y; if (y > maxY) maxY = y; }
  for (let y = Math.floor(minY); y <= Math.ceil(maxY); y++) {
    const xs = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
      if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
        const t = (y - y0) / (y1 - y0);
        xs.push(x0 + (x1 - x0) * t);
      }
    }
    xs.sort((p, q) => p - q);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      for (let x = Math.ceil(xs[i]); x <= Math.floor(xs[i+1]); x++) blendPx(c, x, y, r, g, b, a);
    }
  }
}
function strokePolygon(c, pts, r, g, b, a = 255) {
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
    const dx = x1 - x0, dy = y1 - y0;
    const steps = Math.max(Math.abs(dx), Math.abs(dy));
    for (let s = 0; s <= steps; s++) {
      const t = steps === 0 ? 0 : s / steps;
      blendPx(c, Math.round(x0 + dx*t), Math.round(y0 + dy*t), r, g, b, a);
    }
  }
}

// ---------- WAV encoder (16-bit PCM mono) ----------
function encodeWAV(samples, sampleRate = 22050) {
  const numSamples = samples.length;
  const byteRate = sampleRate * 2;
  const buf = Buffer.alloc(44 + numSamples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + numSamples * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);    // PCM
  buf.writeUInt16LE(1, 22);    // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);    // block align
  buf.writeUInt16LE(16, 34);   // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(numSamples * 2, 40);
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE((s * 32767) | 0, 44 + i * 2);
  }
  return buf;
}
function envADSR(t, dur, a = 0.01, r = 0.05) {
  if (t < a) return t / a;
  if (t > dur - r) return Math.max(0, (dur - t) / r);
  return 1;
}

// 200ms square wave 440 Hz — bomb_place
function sfxBombPlace() {
  const sr = 22050, dur = 0.2, n = Math.floor(sr * dur);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const sq = Math.sin(2 * Math.PI * 440 * t) >= 0 ? 0.4 : -0.4;
    out[i] = sq * envADSR(t, dur);
  }
  return encodeWAV(out, sr);
}
// 300ms filtered noise burst — explosion
function sfxExplosion() {
  const sr = 22050, dur = 0.3, n = Math.floor(sr * dur);
  const out = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const noise = Math.random() * 2 - 1;
    lp += (noise - lp) * 0.15; // low-pass
    const rumble = Math.sin(2 * Math.PI * 60 * t) * 0.5;
    out[i] = (lp * 0.7 + rumble * 0.5) * envADSR(t, dur, 0.005, 0.15);
  }
  return encodeWAV(out, sr);
}
// 100ms two-tone chime — pickup
function sfxPickup() {
  const sr = 22050, dur = 0.1, n = Math.floor(sr * dur);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = t < 0.05 ? 880 : 1320;
    out[i] = Math.sin(2 * Math.PI * f * t) * 0.4 * envADSR(t, dur, 0.005, 0.03);
  }
  return encodeWAV(out, sr);
}
// 500ms low rumble — damage
function sfxDamage() {
  const sr = 22050, dur = 0.5, n = Math.floor(sr * dur);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = 110 - 40 * (t / dur);
    const tone = Math.sin(2 * Math.PI * f * t) * 0.5;
    const noise = (Math.random() * 2 - 1) * 0.2;
    out[i] = (tone + noise) * envADSR(t, dur, 0.01, 0.2);
  }
  return encodeWAV(out, sr);
}

// ---------- Write everything ----------
function write(path, buf) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, buf);
  console.log(`wrote ${path} (${buf.length} bytes)`);
}

write(A('sprites/tiles.png'),     makeTiles());
write(A('sprites/players.png'),   makePlayers());
write(A('sprites/bomb.png'),      makeBomb());
write(A('sprites/explosion.png'), makeExplosion());
write(A('sprites/pickup.png'),    makePickup());

write(A('sfx/bomb_place.wav'), sfxBombPlace());
write(A('sfx/explosion.wav'),  sfxExplosion());
write(A('sfx/pickup.wav'),     sfxPickup());
write(A('sfx/damage.wav'),     sfxDamage());

console.log('done.');
