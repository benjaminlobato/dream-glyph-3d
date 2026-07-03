# dream-glyph-3d

A dream, visualized: the Sinhala letter **ඹ** (U+0DB9, the prenasalized
consonant *m̆ba*) is not a flat character — the flat character is the front-on
projection of a pen line that travels through depth. The stroke starts at z=0
and sinks steadily deeper as it is written, so where the line crosses itself
on paper it actually passes over and under in space.

The piece opens perfectly flat, indistinguishable from the printed letter.
Then it breathes in a loop: a 90° turn to the right as the depth grows in —
the loops progressively acquire depth until, edge-on, the letter is a thin
wave — a swing back to center, a pause, and again. The depth remains after
the first turn; face-on, the orthographic projection collapses it exactly
back to the printed character.

## Run

Any static server from this directory, e.g.:

```sh
python3 -m http.server 8642
```

then open <http://localhost:8642>. (A server is required — ES modules and the
font fetch don't work from `file://`.)

## Sequence

The piece plays a looping sequence, each stage doing the same gesture
(flat → 100° turn with the depth reveal → back to center → pause):

1. the single glyph ඹ
2. a totem — the five prenasalized consonants (ඟ ඦ ඬ ඳ ඹ) fused into one
   column, each letter its own weave
3. a field of three totems, the center one standing taller

## Controls

- **R** — restart the sequence
- **T** — pin the totem stage (toggle; `?totem` URL param works too)
- **E** — the solid extruded letter, for comparison

## How it works

Fonts store outlines, not pen paths, so the writing path is recovered from
the glyph itself (`trace.js`):

1. `main.js` loads Noto Serif Sinhala (OFL) with **opentype.js** and fills
   the glyph outline into an offscreen canvas raster.
2. The raster is thinned to a 1-pixel skeleton (Zhang–Suen).
3. The skeleton is walked edge-by-edge, always preferring the straightest
   continuation through junctions — what a writing hand does — yielding one
   long ordered stroke plus the occasional pen lift.
4. Points get `z` proportional to cumulative pen travel (start `z=0`, end
   `z=depth`), and a flat ribbon is swept along the line — full measured
   stroke width in the letter plane, a sliver of ink-thickness in z, its
   width direction held in the xy plane so the face-on view is exactly the
   drawn stroke. Stroke ends that butt against another stroke are welded.
5. The gesture animates a depth factor `d` from 0→1 during the 90° turn,
   rebuilding the ribbons each frame; the camera is orthographic so the
   centered view is a true 2D projection.

Everything is vendored in `vendor/` (three r160, opentype.js 1.3.4);
no build step, no network needed.

## Rendering the video

`dream-glyph.mp4` is one full 36 s loop (1350×1080, 30 fps). To re-render
after a tweak — with the static server running:

```sh
npm install playwright-core   # once, anywhere; uses the cached chromium
FRAMES_DIR=/tmp/frames node record.mjs
ffmpeg -framerate 30 -i /tmp/frames/%04d.png \
  -c:v libx264 -preset slow -crf 18 -pix_fmt yuv420p -movflags +faststart \
  dream-glyph.mp4
```

`?record` mode in `main.js` renders exact timestamps on demand
(`window.__frame(t)`), so the video is deterministic — no dropped frames,
independent of machine speed.
