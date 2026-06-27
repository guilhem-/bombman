// Per-round arena ambiances. The placeholder atlas only ships one set of
// EMPTY/WALL/BRICK textures, but Pixi's per-sprite `tint` multiplies the
// texture sample channel-wise — so we get 5 visually distinct rounds by
// applying different tint triples without regenerating any art assets.
//
// Each ambiance maps the four wire-level tile kinds (EMPTY / WALL / BRICK /
// RUBBLE) to a 24-bit RGB tint. 0xffffff is the identity (no tint).
//
// Pickup ambiance: the round seed (server-side `seed` + local round counter)
// indexes this list deterministically so every client sees the same look on
// the same round, and the look cycles round-to-round without repeating the
// most recent palette twice in a row.

export const AMBIANCES = [
  {
    name: 'stone',
    label: 'Crypt',
    ground: 0xffffff,   /* no tint — placeholder atlas IS the stone look */
    wall:   0xffffff,
    brick:  0xffffff,
    rubble: 0xffffff,
  },
  {
    name: 'forest',
    label: 'Greenwood',
    ground: 0x9fcf8a,   /* mossy floor */
    wall:   0x7a9870,   /* lichen-covered stone */
    brick:  0xb87655,   /* weathered red clay */
    rubble: 0x806852,
  },
  {
    name: 'desert',
    label: 'Dune Ruins',
    ground: 0xe8cc94,   /* sun-bleached sand */
    wall:   0xc8a878,   /* sandstone */
    brick:  0xd8804a,   /* terracotta */
    rubble: 0x9c704c,
  },
  {
    name: 'ice',
    label: 'Frostgate',
    ground: 0xb0d4ec,   /* glacier blue */
    wall:   0xd8e8f4,   /* pale ice */
    brick:  0x90b0d4,   /* frozen mortar */
    rubble: 0x7894b0,
  },
  {
    name: 'lava',
    label: 'Magma Forge',
    ground: 0x583028,   /* charred floor */
    wall:   0x484040,   /* obsidian */
    brick:  0xff6a28,   /* glowing magma brick */
    rubble: 0x803020,
  },
];

/**
 * Pick the ambiance for a given (seed, round) pair. Deterministic so all
 * clients agree without the server having to push an explicit "ambiance"
 * byte on the wire.
 *
 * @param {number} seed   match seed (from WELCOME)
 * @param {number} round  0-indexed round number within the match
 * @returns {object}      one of AMBIANCES
 */
export function ambianceFor(seed, round) {
  const idx = (((seed >>> 0) + (round | 0) * 7) % AMBIANCES.length + AMBIANCES.length) % AMBIANCES.length;
  return AMBIANCES[idx];
}

// --- User preference (persisted) ---------------------------------------
// 'random' (default) keeps ambianceFor's per-round derivation. Any specific
// AMBIANCES[i].name pins every round of the match to that one look. Stored
// as a plain string under bombman.theme.v1 in localStorage so it survives
// the post-match reload that drops the user back into the pre-lobby.

export const THEME_PREF_KEY = 'bombman.theme.v1';

export function getThemePref() {
  try {
    const v = localStorage.getItem(THEME_PREF_KEY);
    if (!v) return 'random';
    if (v === 'random') return 'random';
    return AMBIANCES.some(a => a.name === v) ? v : 'random';
  } catch (_) { return 'random'; }
}

export function setThemePref(name) {
  try {
    const v = (name === 'random' || AMBIANCES.some(a => a.name === name)) ? name : 'random';
    localStorage.setItem(THEME_PREF_KEY, v);
  } catch (_) { /* noop */ }
}

/**
 * Resolve the ambiance for the current round, honouring the user's pref.
 * The pref read happens here (not in scene.js) so a future "change theme
 * mid-match" path automatically picks up the new value without scene.js
 * having to subscribe to storage events.
 */
export function ambianceForRound(seed, round) {
  const pref = getThemePref();
  if (pref === 'random') return ambianceFor(seed, round);
  const hit = AMBIANCES.find(a => a.name === pref);
  return hit || ambianceFor(seed, round);
}
