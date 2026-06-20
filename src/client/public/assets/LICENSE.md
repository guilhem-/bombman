# Asset Licenses

All shipped assets in this directory are **CC0 / Public Domain** unless noted
below. No attribution is legally required for CC0, but sources are listed for
transparency. CC-BY assets (if any) carry mandatory attribution and are
explicitly tagged.

## Currently shipped — placeholders (CC0, this project)

Generated programmatically by `scripts/make-placeholders.mjs`. Released into
the public domain under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/).
No attribution required.

### Sprites

| File                          | Format         | Description                            |
| ----------------------------- | -------------- | -------------------------------------- |
| `sprites/tiles.png`           | 64x64 RGBA     | 4x4 tile atlas (wall, brick, rubble, empty, 8 floor variants) |
| `sprites/players.png`         | 64x128 RGBA    | 8 colors x 4 directions, 16x16 cells   |
| `sprites/bomb.png`            | 64x16 RGBA     | 4-frame bomb animation                 |
| `sprites/explosion.png`       | 80x16 RGBA     | 5-frame explosion (center, arms, caps) |
| `sprites/pickup.png`          | 160x16 RGBA    | 10-item pickup atlas                   |

### SFX

All 16-bit PCM mono 22050 Hz WAV. Synthesized from oscillators + noise +
ADSR envelopes.

| File                       | Length | Source             |
| -------------------------- | ------ | ------------------ |
| `sfx/bomb_place.wav`       | 200 ms | 440 Hz square      |
| `sfx/explosion.wav`        | 300 ms | LP noise + rumble  |
| `sfx/pickup.wav`           | 100 ms | 880 / 1320 Hz chime|
| `sfx/damage.wav`           | 500 ms | Sweep + noise      |

## Not yet shipped

- **Music** (`assets/music/`) — see `assets/music/README.md` for the four
  required tracks and a list of CC0/CC-BY sources to pull from.
- **Fonts** (`assets/fonts/`) — empty; see `assets/TODO.md` for OFL/CC0
  suggestions.
- **UI** (`assets/ui/`) — empty; intended to receive Kenney UI Pack (CC0)
  when manual download is possible. See `assets/TODO.md`.

## Network fetch attempts (2026-05-28)

The following Kenney packs were attempted via `curl` but the CDN returned
HTTP 404 for every guessed path, including `/api/products/<slug>`. **No
third-party bytes were saved.** When manually downloaded, append entries
here in the table below.

| Pack                  | Source URL                                | License | Attribution |
| --------------------- | ----------------------------------------- | ------- | ----------- |
| _Kenney Bomb Party_   | https://kenney.nl/assets/bomb-party       | CC0     | (none)      |
| _Kenney 1-Bit Pack_   | https://kenney.nl/assets/1-bit-pack       | CC0     | (none)      |
| _Kenney UI Pack_      | https://kenney.nl/assets/ui-pack          | CC0     | (none)      |
| _Kenney Impact Sounds_| https://kenney.nl/assets/impact-sounds    | CC0     | (none)      |
| _Kenney Sci-Fi Sounds_| https://kenney.nl/assets/sci-fi-sounds    | CC0     | (none)      |
| _Kenney Music Brass_  | https://kenney.nl/assets/music-loops-brass| CC0     | (none)      |

## License summary

- **CC0 1.0**: https://creativecommons.org/publicdomain/zero/1.0/  
  No restrictions. Commercial use OK. No attribution required.
- **CC-BY 4.0** (only if added later): https://creativecommons.org/licenses/by/4.0/  
  Commercial use OK with attribution. Credit string belongs next to each
  asset's row above.
- **SIL OFL 1.1** (fonts only): https://scripts.sil.org/OFL  
  Bundling OK with the project; cannot be sold standalone.
