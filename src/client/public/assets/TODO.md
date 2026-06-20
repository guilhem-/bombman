# Asset TODO

## Network fetches attempted on 2026-05-28

All Kenney CDN URLs (current best guesses) returned **HTTP 404 / HTML error
page** — the Kenney site appears to use signed/timestamped CDN paths that
rotate, and the `/api/products/<slug>` endpoint also returns 404. No bytes
were saved.

Tried:

- `kenney_bomb-party.zip` (sprites) — 404
- `1-bit-pack.zip` (fallback sprites) — 404
- `kenney_ui-pack.zip` (UI) — 404
- `impact-sounds.zip` (sfx) — 404
- `sci-fi-sounds.zip` (sfx) — 404
- `https://kenney.nl/api/products/bomb-party` — HTTP 404 (143 bytes)

## To fetch manually when possible

Browse https://kenney.nl/assets and download fresh ZIPs (CC0):

1. **Bomb Party** — https://kenney.nl/assets/bomb-party
2. **1-Bit Pack** — https://kenney.nl/assets/1-bit-pack
3. **UI Pack** — https://kenney.nl/assets/ui-pack
4. **Impact Sounds** — https://kenney.nl/assets/impact-sounds
5. **Sci-Fi Sounds** — https://kenney.nl/assets/sci-fi-sounds
6. **Music Loops: Brass** — https://kenney.nl/assets/music-loops-brass

After download, unzip relevant sub-files into `assets/sprites/`,
`assets/ui/`, `assets/sfx/`, `assets/music/`, and update
`assets/LICENSE.md`. Replace the synthesized placeholders only if the new
art truly fits the 16x16 tile grid the engine expects.

## Music

See `assets/music/README.md` — no music shipped. Pull from FreePD (CC0)
or Incompetech (CC-BY) when ready.

## Fonts

`assets/fonts/` is empty. Suggested CC0/OFL sources:

- **Press Start 2P** (OFL) — https://fonts.google.com/specimen/Press+Start+2P
- **VT323** (OFL) — https://fonts.google.com/specimen/VT323
- **Kenney Fonts** (CC0) — https://kenney.nl/assets/kenney-fonts

Subset to ASCII printable + a few glyphs to keep < 30 KB.
