// Tiny localStorage-backed session scoreboard.
// Schema: bombman.session.v1 = [{ name: string, wins: number, kills: number }]
// Sorted by wins desc on read. Trimmed to 20 entries to keep storage tiny.

const KEY = 'bombman.session.v1';
const MAX_ENTRIES = 20;

function _load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((e) => e && typeof e.name === 'string').map((e) => ({
      name: e.name.slice(0, 12),
      wins: (e.wins | 0) || 0,
      kills: (e.kills | 0) || 0,
    }));
  } catch (_) { return []; }
}

function _save(arr) {
  try { localStorage.setItem(KEY, JSON.stringify(arr.slice(0, MAX_ENTRIES))); } catch (_) {}
}

// Bump the win counter for `winnerName`. Creates the entry if missing.
export function record(winnerName, killsDelta = 0) {
  const name = String(winnerName || '').trim().slice(0, 12);
  if (!name) return;
  const arr = _load();
  let row = arr.find((e) => e.name === name);
  if (!row) { row = { name, wins: 0, kills: 0 }; arr.push(row); }
  row.wins += 1;
  row.kills += killsDelta | 0;
  arr.sort((a, b) => b.wins - a.wins || b.kills - a.kills);
  _save(arr);
}

// Returns a sorted-by-wins-desc copy of the scoreboard.
export function read() {
  return _load().sort((a, b) => b.wins - a.wins || b.kills - a.kills);
}
