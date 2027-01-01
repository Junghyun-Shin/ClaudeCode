# DEFCON board

A wall-mounted DEFCON status board, rebuilt from two film frames and shown in the browser: a red LED countdown
(days, hours, minutes, seconds), a red DEFCON sign and five lamp-lit number panels, seen from a fixed front view.

The picture is not drawn by the browser. Every lamp of the board is path traced offline into its own image
layer, and the browser only adds the layers up. Light is linear, so the sum is exactly the picture a path
tracer would give for that state of the board: glow on the glass, light spilling on the paint and reflections
included. On top of the sum runs a simulation of the device (countdown, relays, lamp filaments that warm up and
fade) and its sound.

![The board as the plate shows it: 03 00 22 34, level 3](docs/img/front.jpg)

The picture above is the 2k plate summed for the first-run state; `docs/img/front_all_on.jpg` shows every
emitter on.

## Run it

    node app/tools/serve.mjs --port 8080

Then open http://127.0.0.1:8080/. Node 22 or later, no packages to install. The page needs WebGPU or WebGL2
with float render targets. The plate comes in three sizes (1k, 2k and 4k: 960 x 600, 1920 x 1200 and
3840 x 2400 pixels), and the page picks the one that fits the window: on a desktop that is the 4k plate for
all but small windows (2k where the browser reports 2 GB of memory or less), and it loads behind the 1k
picture, which is there first. A phone or a tablet gets
at most 2k that way unless it reports 8 GB of memory: the 4k plate needs 340 to 820 MB of GPU memory by the
engine's estimate and could not be tried on a real phone, where a tab that is closed for its memory would be
the worst outcome. The sheet says so below its Quality keys, which choose any size by hand, and a page that
ended while the 4k plate was loading starts without it the next time and says why.
`app/` is a plain folder of static files: served from an https address it can also be put on a home screen
(`app/README.md`).

To host it with GitHub Pages: in the repository's settings, under Pages, choose the source "Deploy from a
branch", this branch and the folder "/ (root)". GitHub then serves the repository as it is, and the page is at
`https://<owner>.github.io/<repository>/defcon-board/app/`. The empty file `.nojekyll` at the root of the
repository is there for that: without it GitHub would run the files through Jekyll first. (Set up by hand in
the settings; it was not tried from the machine this was built on.)

Controls: click a number panel or press 1 to 5 to change the level; the sheet (button at the edge, or S) holds
the countdown target, hold / resume / reset, exposure, room lights, sound and the diagnostics.

## How it is made

    ref/                 the two reference frames and what was measured from them (local only, not in git)
    docs/SPEC.md         the board as measured: geometry, light, materials, what is measured and what is inferred
    docs/RUNTIME_SPEC.md the contract between the bake and the browser: plate format, display transform,
                         simulation, sound, tests
    pipeline/metrology/  LED lattice detection, homographies, rectification, camera fit, patch comparison
    pipeline/scene/      the 3D scene (Blender as a Python module, Cycles), look calibration against the frames
    pipeline/bake/       renders one scene-linear layer per emitter, writes the plate and checks both
    pipeline/common/     layout, tile codec, display transform, plate writer (the reference implementations)
    pipeline/audio/      synthesis of the relay, tick and room-tone sounds
    pipeline/make_icons.py
                         home screen and tab icons, cut from one render of the number panel
    app/                 the browser runtime: engine (WebGPU / WebGL2), simulation, sound, UI, tests
    app/plates/          the baked plates (log-encoded 16-bit PNG tiles, one or more per emitter)

1. **Measure.** The 244 lit LEDs in the two frames give a plane homography per frame; both frames are rectified
   into the LED plane and everything is measured there in LED pitches (`docs/SPEC.md`).
2. **Build and calibrate.** The scene is built from those measurements. Its lamps are rendered separately from
   the two reference cameras and their levels and colours are fitted to matched patches of the frames.
3. **Bake.** 117 emitters (2 room lights, 104 LED groups, 5 number panels, the sign's optional backlight,
   the lamps behind the unit's labels, 4 indicator lamps) are rendered from the front view, each alone, into scene-linear layers.
4. **Run.** The browser forms `sum(weight x layer)` in a float target, applies the display transform (exposure,
   glare, tone curve, gamut, dither) and presents it. The simulation supplies the weights.

## Bake it again

Needs Python 3.11+ with `bpy` (Blender 5.x as a module), `numpy`, `scipy`, `opencv-python`, `OpenEXR`, `pillow`.

    export DEFCON_TEXCACHE=/some/scratch/dir    # lettering maps, one folder for each state of textures.py
    python -m pipeline.bake.bake render   --tier 2k --work /some/work/dir --quality final
    python -m pipeline.bake.layerscan /some/work/dir/2k
    python -m pipeline.bake.bake assemble --tier 2k --work /some/work/dir --plates app/plates
    python -m pipeline.bake.bake verify   --tier 2k --work /some/work/dir --plates app/plates
    python -m pipeline.bake.bake assemble --tier 1k --from-tier 2k --work /some/work/dir --plates app/plates
    python -m pipeline.bake.bake index    --plates app/plates 1k 2k

`verify` recomposes two states from the plate and compares each with an independent render (other seed, all
emitters in one render): the first-run state (03 00 22 34, level 3) and the state with every emitter on,
which exercises every layer. The gate is: mean difference of 16 px blocks below 1 %, RMS below 3 %, every
region of the board within 2 %. The plate in `app/plates/` measured:

| State | mean | RMS | worst region | picture, mean difference |
|---|---|---|---|---|
| 03 00 22 34, level 3 (2k / 1k) | +0.12 % / +0.13 % | 0.61 % / 0.44 % | 0.52 % | 0.28 / 255, 0.21 / 255 |
| every emitter on (2k / 1k) | +0.09 % / +0.10 % | 0.62 % / 0.46 % | 0.48 % | 0.32 / 255, 0.24 / 255 |

These gates compare renders that are made in the same way, so they do not see what the denoiser takes from a
layer whose light was found by chance. `layerscan` does: it compares every layer with its own raw image, zone
by zone. On this plate it named one layer of 117, the blue indicator lamp (6 % of the light missing in the zone
from 0.1 to 1 % of the layer's peak, 11 % on the face beside the lamp): Cycles had not sampled its dim glass
as a light. That layer was rendered again with the glass sampled as a light (denoised / raw now within 0.4 %
of 1 in every ring round the lamp); the other three lamp layers, rendered again with the same code, came out bit
for bit as baked.

On 4 CPU cores the 2k bake takes two to two and a half hours when it has the machine to itself (2 h 03 min
for an earlier plate). This run shared the cores with other renders throughout and took 4 h: two full-plate
room layers of 48 and 45 minutes, 104 LED layers of 25 to 106 seconds (95 minutes), the numerals, the sign,
the label and the lamps in 15 minutes, two check renders of 17 and 19 minutes, and 2 minutes to assemble and
verify both tiers.

## Tests

    node app/tools/run_tests.mjs            all suites (headless Chromium through Playwright)
    node app/tools/run_tests.mjs engine     only the engine suites

The browser results are compared with the Python reference implementations in `pipeline/common/`, so the tests
need the same Python environment (set `DEFCON_PYTHON`). Without it the gates that are defined against the
numpy reference (sum, display transform, presented canvas, end-to-end check) fail; only the audio
cross-check is skipped.

## Fonts

Label lettering: Saira Condensed Medium and SemiBold; small print: Barlow Condensed Bold (all SIL Open Font
License 1.1, copies and licences in `pipeline/assets/fonts/`). Sign lettering: GNU FreeSans Bold from the system
(`fonts-freefont-ttf`). They stand in for the lettering of the original, which is not identified.
