# Music Tracks (TODO)

This directory is intentionally empty in the repo. Drop OGG files here when
sourced. Howler.js / browser audio will pick them up by name.

## Required slots

| Filename       | Mood                                  | Target length | Target size |
| -------------- | ------------------------------------- | ------------- | ----------- |
| `lobby.ogg`    | Pre-match menu / character select     | 30–60 s loop  | < 300 KB    |
| `classic.ogg`  | Standard match background             | 60–90 s loop  | < 400 KB    |
| `br.ogg`       | Battle royale (tense, building)       | 60–90 s loop  | < 400 KB    |
| `victory.ogg`  | End-of-match sting                    | 5–10 s        | < 100 KB    |

Total music budget: **< 1.2 MB** so the full asset bundle fits the ESP32-C3
LittleFS partition (~2.5 MB after gzip).

Encode at **64 kbps mono OGG Vorbis** — plenty for chip-tune-style loops and
keeps the bundle tiny:

```bash
ffmpeg -i input.wav -c:a libvorbis -b:a 64k -ac 1 -ar 22050 output.ogg
```

## License-compatible sources

Prefer CC0 (no attribution). CC-BY is acceptable but must be credited in
`assets/LICENSE.md`.

### CC0 (preferred)

- **FreePD** — https://freepd.com/  
  All tracks Public Domain / CC0. Search by mood (Action, Suspense, Upbeat).
- **OpenGameArt CC0 music** — https://opengameart.org/art-search-advanced?field_art_type_tid%5B%5D=12&field_art_licenses_tid%5B%5D=4&sort_by=count
- **Free Music Archive — CC0 filter** — https://freemusicarchive.org/

### CC-BY (fallback)

- **Incompetech (Kevin MacLeod)** — https://incompetech.com/music/royalty-free/  
  CC-BY 4.0. Attribution: `Music: <Title> by Kevin MacLeod (incompetech.com)
  Licensed under Creative Commons: By Attribution 4.0`.
- **OpenGameArt CC-BY music** — https://opengameart.org/art-search-advanced?field_art_type_tid%5B%5D=12&field_art_licenses_tid%5B%5D=2

When you add a track here, also update `assets/LICENSE.md` with the source URL
and license.

## Client wiring (audio.js)

The client expects the slots above by exact filename. The Howl loader silently
no-ops on 404, so missing tracks are tolerated — but the corresponding scene
transitions just won't have music.

Scheduled crossfades (see `src/client/game/scene.js` + `src/client/main.js`):

| Transition                         | Track call (ms fade)                  |
| ---------------------------------- | ------------------------------------- |
| Splash → lobby                     | `playMusicCrossfade('lobby', 400)`    |
| Lobby JOIN succeeds → match start  | `playMusicCrossfade('classic', 700)`  |
| `OP.EVENT ROUND_END` winner sting  | `playMusicCrossfade('victory', 600)`  |
| After winner reveal → next round   | `playMusicCrossfade('classic', 900)`  |
| Mode change to Battle Royale       | `playMusicCrossfade('br', 700)`*      |

*BR crossfade is wired through the `MODE_CHANGE` event path. Map a future
`mode == 1` dispatcher in `scene.js` to it when implementing the mode picker.

## Ducking

Big SFX call `Audio.duck(amount, ms)` to dip the music briefly so the bass of
an explosion isn't masked. Today only `EXPLOSION` (0.5 / 220 ms) and
`ROUND_END` (0.8 / 600 ms) duck; add more sites as feedback dictates.

