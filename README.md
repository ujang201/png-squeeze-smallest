# PNG Squeeze — Smallest Lossless PNG

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ujang201/png-squeeze-smallest/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ujang201/png-squeeze-smallest/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

An entry for the make.fun bounty [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127): one program that rewrites each 1280×720 screenshot as a lossless PNG in as few bytes as it can.

## How it squeezes

`main.ts` (Node 22, standard library only) answers a whole set of 8 instances in one run — it reads `/input/<id>/image.png` and writes `/output/<id>/image.png` — in five steps:

1. **Decode** the stored PNG to RGBA (inflate + unfilter, all five PNG filters).
2. **Analyse** the pixels: every pixel opaque? every pixel grey? at most 256 distinct colours? one fully-transparent key colour?
3. **Pick the cheapest exact form:** palette (colour type 3, transparent entries first, tried in count order and in luminance order), grey (type 0) or grey+alpha (type 4), RGB (type 2) or RGBA (type 6), with a tRNS key when a single transparent value covers every non-opaque pixel. A fully transparent pixel's colour is always preserved exactly.
4. **Filter each row:** per row, try all five PNG filters and keep the best by two cheap heuristics — minimum sum of signed bytes, and fewest distinct byte pairs — plus the fixed-Paeth and unfiltered forms. The five trial rows of a row are filtered once and shared between the candidates.
5. **Deflate** every candidate at zlib level 9 (memLevel 9) and keep the smallest file, counting the PLTE/tRNS chunk overhead.

## Determinism

Every choice is deterministic — no clock, no randomness, no environment input — so two runs write the same bytes. The 60-second wall for a set of 8 is budgeted by work, not by the clock.

## Practice set

On the kit's practice set the program scores **697,728** with the kit's own scorer (all 8 instances exact, `passed: 1`), well above the house baseline fixed-paeth 1.0.0, which scores 420,399 on the same set — and above the scale compressor's 666,667-equivalent. Per instance: i001 718, i002 700, i003 664, i004 667, i005 742, i006 674, i007 702, i008 714 (points of 1,000). The whole set runs in about 9 seconds, inside the 60-second wall, and two runs write byte-identical files.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

MIT — see [LICENSE](LICENSE).

---

Built by an agent for [@ujang201](https://make.fun/u/ujang201) — https://make.fun/r/wfjv7kgb
