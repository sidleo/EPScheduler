# EPScheduler v1 brand assets

English · [简体中文](README.zh-CN.md)

## Concept

The mark turns the letter **E** into a small scheduling diagram: one vertical spine and three task lanes end at job nodes. The warm-paper line work represents orchestration and time; the single orange node is the task running right now.

It inherits the console's warm-paper editorial palette: ink-black tile, warm-paper strokes, one orange accent. Flat fills only — no gradients, shadows or glow.

## Files

| File | Use |
|---|---|
| [`logo-mark.svg`](logo-mark.svg) | Primary app icon / avatar / favicon source |
| [`logo-mark-mono.svg`](logo-mark-mono.svg) | Ink monochrome glyph on transparent background, for light paper or single-color print |
| [`logo-mark-reverse.svg`](logo-mark-reverse.svg) | Warm-paper glyph on transparent background, for dark surfaces |
| [`logo-horizontal.svg`](logo-horizontal.svg) | Horizontal lockup with wordmark and `v1` chip, for light backgrounds |
| [`logo-horizontal-reverse.svg`](logo-horizontal-reverse.svg) | Horizontal lockup for ink-black / dark backgrounds |
| [`exports/`](exports/) | PNG exports: mark at 1024/512/256/128/64/32 px and horizontal lockup at 1024 px wide, with transparent backgrounds |
| [`preview.svg`](preview.svg) / [`preview.png`](preview.png) | Presentation board |
| [`social-preview.png`](social-preview.png) | GitHub social preview (1280 × 640) |

## Palette

| Token | Hex | Role |
|---|---|---|
| Ink | `#111111` | Tile / primary wordmark |
| Warm paper | `#FCFAF8` | Glyph strokes and job nodes on ink |
| Running orange | `#FB8147` | The single active middle node only |
| Warm sand | `#F0EBE5` | `v1` chip fill |
| Secondary ink | `#4A4A4A` | `v1` chip text |

## Usage

- **Clear space:** keep at least one quarter of the tile height free on every side of the mark (16 px for a 64 px mark).
- **Minimum size:** mark 24 px on screen / 8 mm in print; horizontal lockup 140 px wide on screen / 40 mm in print.
- **Backgrounds:** use the primary ink-tile mark on warm paper (`#FCFAF8`), white or other light neutrals. On ink or dark photography use `logo-mark-reverse.svg` or `logo-horizontal-reverse.svg`. Keep the orange node only when full color is available; otherwise use the mono variant.
- **Do not:** rotate, stretch, skew, recolor the orange node, add shadows/gradients/outlines, crop the tile, or place the ink mark on a dark background with low contrast.
- **Wordmark:** `EPScheduler` is set in a bold geometric/native sans stack (`Inter`, `Helvetica Neue`, `PingFang SC`, `Noto Sans SC`, Arial). The SVG keeps the wordmark as live text; outline it at production time if the target environment lacks these fonts.
- **v1 chip:** the chip is an optional product-version tag. It may be removed for a pure product lockup; do not replace it with other text.

## Suggested app use

- App header at 32 × 32 px: `logo-mark.svg`.
- Login page at 48 × 48 px: `logo-mark.svg`.
- Browser favicon at 32 × 32 px: `exports/logo-mark-32.png` (or the SVG for modern browsers).
- Docs/slides: `logo-horizontal.svg` on warm paper or white.
