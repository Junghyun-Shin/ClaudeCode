# DEFCON board: the browser runtime

This directory is the whole web app: one page, plain ES modules, no dependencies, no bundler, relative URLs
only. The page shows the baked plate in `plates/` (one HDR image per light source, summed on the GPU and
developed for the display), simulates the device (countdown, relays, lamp filaments) and plays its sound.
The contract it implements is `docs/RUNTIME_SPEC.md`; the engine has its own notes in `src/engine/README.md`.

## Serve

    node app/tools/serve.mjs --port 8080

Then open http://127.0.0.1:8080/. Node 22, nothing to install.

- Any static file server will do for a page of its own: the page requests only files below its own URL
  (`src/`, `plates/`, `audio/`, `icons/` and `manifest.webmanifest`) and needs nothing from the server but the usual MIME types for `.js` and
  `.css`. Copy `app/` anywhere.
- One case needs more. Inside a frame that is sandboxed without `allow-same-origin` (some embedding hosts
  do that) the page has no origin, so its own modules, plates and sounds are cross-origin requests, and
  the browser delivers them only when the server sends `Access-Control-Allow-Origin`. `serve.mjs` sends
  `Access-Control-Allow-Origin: *` with every answer (`--no-cors` switches that off); another server has to
  be told to. Without the header the page says so in words ("The page runs in a sandboxed frame without
  "allow-same-origin". There a browser loads the parts of the page only if the server sends the header
  "Access-Control-Allow-Origin", and this server does not. ...") instead of blaming the connection.
- WebGPU exists only in a secure context (https, or `localhost` / `127.0.0.1`). On plain http from another
  host the page runs on WebGL2, which shows the same picture without HDR output.
- The page can go on a home screen: it links `manifest.webmanifest` (fullscreen, relative addresses, so it
  works from any folder) and the icons in `icons/`. A browser offers that only at an https address (on a
  phone or a tablet through its share menu or its main menu). There is no service worker, so the installed
  page needs the network like the page in a tab. This was not tried on a device: see the limits below.
- `serve.mjs` sends `Cache-Control: no-store`, so a reload always shows the files on disk. Other options:
  `--host`, `--root <dir>`, and `--throttle-kbps N --latency-ms N` to try a slow line.
- Switches in the address bar: `?backend=webgpu|webgl2`, `?tier=<name>` (for example `1k`), `?hdr=off|force`.
- The plate has three sizes: `1k` (960 x 600), `2k` (1920 x 1200) and `4k` (3840 x 2400). With Quality on
  Auto the page shows the 1k plate first and then loads the smallest one that has a plate pixel for every
  device pixel: on a desktop that reports 4 GB of memory or more, or nothing (`navigator.deviceMemory`),
  that is 4k for every canvas wider than about 1302 and higher than about 823 device pixels (a maximised
  window on a monitor of 1920 x 1080, a small one on a high-density screen; a maximised window on a screen
  of 1366 x 768 stays at 2k). A desktop that reports 2 GB gets 2k, one that reports less 1k or 2k. A
  phone or a tablet gets at most 2k from Auto unless it reports 8 GB of memory (`navigator.deviceMemory`;
  Safari reports nothing, so an iPhone or an iPad gets 2k): that is a rule of the engine, made because the
  4k plate needs 340 to 820 MB of GPU memory by the engine's estimate and could not be tried on a real
  phone, where a tab that is closed while it loads would be the worst outcome. A touch-only computer and
  Android on a television count as tablets here. When Auto has left plates out, the line below the Quality
  keys names them and says why ("Showing 2k, 1920 x 1200. Auto leaves out 4k on this device to save
  memory; press 4k to load it."); the line follows the window. The Quality keys (Auto, 1k, 2k, 4k) and
  `?tier=` choose any size by hand, whatever the device reports. The numbers are in `src/engine/README.md`
  ("Memory estimate").
- Load guard: while a plate above 4 megapixels is on its way, the page keeps a note in `localStorage`
  (`defcon-board/v1/guard/<id>`, one for each page that is open) and holds a Web Lock of the same name,
  which the browser takes back when the page ends, however it ends. The note goes when the plate has
  arrived, when the load is given up (by a key, or by Auto when the window got smaller) and when the page
  is left. A page that finds, at its start, a note with no lock behind it concludes that a page ended
  while the plate loaded. It records that (`defcon-board/v1/guard`), starts on Auto (or on another size
  if the settings store one), which then leaves such plates out on this device, and says "The 4k plate
  did not finish loading last time, so Auto leaves it out now. Press 4k to try again." A press of that key
  is the way back: when the plate has arrived whole, the record is gone and Auto takes the plate again.
  What it cannot see: a page that ends after the plate has arrived, and anything in a browser without
  storage; without Web Locks a second page takes the note of a page that is alive for a failure.
  (`src/ui/loadguard.js`; the cases "load guard" of `ui.test.mjs` end a page's renderer while the plate
  loads.)
- `window.defconBoard` exposes the parts for tests and for the console (`engine`, `sim`, `audio`, `ui`,
  `loop`, `store`, `problems()`, `resultCode()`).

Controls: click or tap a number panel, or press 1 to 5, to change the level; Space holds and resumes the
countdown; S opens the settings sheet (countdown target, display, sound, indicators, diagnostics); F is
fullscreen; Esc closes panels. The sound is off until it is switched on with the sound key in the corner, in
the sheet or with M (which mutes afterwards): a browser plays nothing before a user gesture.

How the controls behave when something is in the way:

- Nothing a control does can make the picture flash faster than three times a second (specification,
  section 7), however it is used: a key that is held down acts once, the test strip and the screen mode
  change at most once per 350 ms / 500 ms, faders and the exposure keys are ramped over 150 ms and turn
  around at most every 200 ms, and the engine is asked for a plate at most once per 350 ms
  (`src/ui/limiter.js`). A notice comes up from nothing at most once per 350 ms (a text that replaces a
  standing one is not held back). A level, a hold or a countdown value set by hand is limited by the
  simulation.
- The corner keys hide after 3 s without input. The tap or click that brings them back presses none of
  them: a key that was hidden when the finger came down is not pressed by that gesture (for 700 ms). A
  tap on a number panel still sets the level.
- "Sound on" is said when every sound file is there. On a slow line the page says "Loading the sound…"
  meanwhile. When files cannot be loaded, the page says how many and why, the sound key shows a warning
  mark, and the next press of the key asks for the files again (the press after that switches the sound
  off); files are also asked for again when the network comes back.
- Every press of a Quality key asks the engine, also the key that is chosen already and Auto: that is how
  a plate that could not be loaded is tried again from the sheet. The notice names the plate, the cause in
  a few words, what is shown instead and the key to press. Without a press the engine tries again by
  itself (after 30 s, 2 min, then every 10 min, and when the network comes back) as long as the cause may
  pass; the automatic choice shows the next best plate meanwhile.
- A server that stops answering ends in a message, not in "Loading…" for ever: the plate index and the
  manifests are given up after 15 s without a byte and asked for again (four attempts, so a server that
  never answers is reported after 62 s). From the first attempt that failed the loading line says why it
  takes long: "Loading… the server does not deliver the plate (connection stalled). Trying again."

## Test

    node app/tools/run_tests.mjs                   # all 14 files, one after the other
    node app/tools/run_tests.mjs engine e2e        # only files whose name contains one of the words
    node app/tools/run_tests.mjs --list            # also: --bail, --verbose, --timeout-s N, --json out.json
    node app/tests/e2e.test.mjs                    # a single file: TAP output with the measured numbers

The runner prints one row per case with the numbers the case measured, one line per suite, and for every
failed case its message and the top of its stack. It exits with 1 when a file failed. A case marked `todo`
is a documented limit: measured, not met, not counted as a failure. A case marked `skip` did not run.

What the tests need:

- Node 22 and Playwright with its Chromium, resolvable as `require("playwright")` (for example through
  `NODE_PATH`). Nothing is downloaded by the tests.
- Python 3 with `numpy`, `scipy` and `opencv-python` for the reference implementation in `pipeline/`. It is
  taken from `DEFCON_PYTHON`, else `.venv/bin/python` in the project root, else `python3`. Without it the
  gates that are defined against the numpy reference (T3, T4, T5, the end-to-end check) fail; the audio
  cross-check is reported as skipped and two simulation cases say in their numbers what they left out.
- About 18 minutes on four CPU cores without a GPU (Chromium then renders both backends in software), one
  browser at a time.

The browser tests ask for the tier named `1k` (else the smallest tier; `DEFCON_TEST_TIER` names another
installed tier, and a name that is not installed stops the run) of
whatever plate is in `plates/`. Sizes, emitters, regions and defaults are read from its manifest, and the
numpy references are computed from the same files and cached in `DEFCON_TEST_CACHE` (default: the system's
temporary directory, `defcon-board-tests/`). The cache key contains the manifest and the reference sources,
so a new plate gets new references by itself. The page tests name that tier in the address (`?tier=`),
also the last case of `ui.test.mjs`, which otherwise loads the page as shipped (automatic backend;
`DEFCON_UI_SKIP_AUTO=1` leaves that case out). Three cases of `ui.test.mjs` do not, because the choice
among the installed tiers is what they are about: "a phone without 8 GB" and the first two "load guard"
cases let the page choose on WebGL2, so with the 4k plate installed they load the 2k plate whole several
times, and the first "load guard" case loads the 4k plate whole twice and starts it a third time
(`DEFCON_UI_SKIP_4K=1` leaves that case out; all three are skipped by themselves when no tier above
4 megapixels is installed). The 4k
plate is also loaded by one case of `engine-bands.test.mjs` (rows of the sum against its texels, both
backends). The automatic choice itself is tested as arithmetic (`engine-units.test.mjs`, with the numbers
of the installed plate) and in the browser on the small three-tier test plate (`engine-load.test.mjs`,
also with the phones and tablets that Chromium emulates).

| File | Suite | What it checks |
| --- | --- | --- |
| `engine-codec.test.mjs` | T1 codec | every tile of the plate decodes, checksums match the manifest, half floats equal the Python decoder |
| `sim.test.mjs` | T2 sim | digit mapping, countdown arithmetic, lamp model, level changes, hold / resume, determinism |
| `engine-sum.test.mjs` | T3 sum | accumulation read back from the GPU against numpy, both backends, 32-bit and forced 16-bit target |
| `engine-bands.test.mjs` | | a layer stored as bands (the fill light of the room in the 4k tier is two files) adds up like one tile: a small plate split by the plate writer, against numpy, against the same plate with whole tiles and against the exact sum of the texels, both backends; the last case loads every installed tier that has bands (the 4k tier) whole on both backends and compares rows of it with the sum of its texels |
| `engine-display.test.mjs` | T4 display | display-linear image against `display.py`: sRGB and P3, peak 1 and 4, glare off and on |
| `engine-present.test.mjs` | T5 present | the canvas against `to_srgb8` at 1:1, viewport fits, edge fill, P3 and HDR canvas, hit testing |
| `ui.test.mjs`, `ui-units.test.mjs` | T6 ui | level by click, tap and key, shortcuts, settings across a reload, no storage, window sizes, no errors; the flash limit of every control, the waking tap, seconds on time after a new target and a return to the tab, Quality keys and sound with a failing network, a sandboxed frame; a phone without 8 GB on Auto and the line that names the plate it left out, also after the screen is turned; the load guard (renderers ended while the largest plate loads, several pages at once, a load that Auto gives up, a reload and a page that is left and comes back, the way back) |
| `audio.test.mjs`, `audio-browser.test.mjs` | T7 audio | every sound rendered offline and through the engine in Chromium: level, clipping, duration, timing; what `files()` reports while files load and fail |
| `engine-load.test.mjs` | | tiers, progressive loading, slow, failing and stalled networks, damaged tiles, tiers that cannot be loaded and their retries, the limits of the automatic choice (also for the tier shown first) and what the engine reports when the choice changes |
| `engine-recovery.test.mjs` | | lost GPU device and lost WebGL context |
| `engine-units.test.mjs` | | pure engine modules (among them the memory estimate and the tier choice with a 4k tier on desktops, phones and tablets), the index / manifest loader with its watchdog, `serve.mjs`, the TAP parser of the runner |
| `e2e.test.mjs` | E2E page | the page as a user gets it, against the numpy picture (below) |

Switches for development: `DEFCON_UI_ONLY`, `DEFCON_LOAD_ONLY` (for `engine-load.test.mjs`) and
`DEFCON_E2E_ONLY` (comma-separated parts of case titles), `AUDIO_TEST_ONLY` (one part of a title),
`DEFCON_UI_SKIP_AUTO=1`, `DEFCON_UI_SKIP_4K=1`, `DEFCON_UI_AUTO_BUDGET_S` and `DEFCON_E2E_BUDGET_S` (seconds
to wait for a complete tier, default 240), `DEFCON_BANDS_SKIP_INSTALLED=1` (leaves out the case of
`engine-bands.test.mjs` that loads the installed 4k tier: it needs about 2 GB of memory with the software
renderer) and `DEFCON_BANDS_PLATES=<folder with an index.json>` (that case on the tiers of another folder,
for example a bake before it is installed).

### The end-to-end check

`e2e.test.mjs` loads `index.html` in headless Chromium with the presentation flags of the specification
(section 10), holds the page's clock at one instant so that the first-run display (03 00 22 34, level 3)
stands still, waits for the test tier and compares

- the accumulation buffer of the page with numpy for the weights the simulation produced (the T3 limits),
- a screenshot of the canvas with the numpy picture for the same weights, resampled to the canvas size by
  the rule of section 6 (mean difference at most 2/255; at most 2 codes on the plate, 3 in the edge fill),

for the default state and again after the level was changed to 1, on the backend the page chooses and on
the other one. Five more cases load the page with `localStorage` throwing, with `navigator.gpu` removed, at
390 x 844 with device pixel ratio 3 and touch, at 2560 x 1440, and with `prefers-reduced-motion`; each
changes the level with the pointer and checks the lamps. Every case fails on a console error, a page error,
an unhandled rejection, a failed request, an HTTP status of 400 or more, or a request to another origin.

The pictures are saved in `app/tests/out/`: `<case>.png` is the canvas as the browser showed it,
`<case>.reference.png` the numpy picture it was compared with, `<case>.page.png` the whole page after the
level change. Look at them after a change to the plate or to the presentation.

### Measured

Headless Chromium 158, both backends on SwiftShader (no GPU), the installed 1k plate. The two backends give
the same numbers.

| Gate | Limit | Measured |
| --- | --- | --- |
| T1 tiles decoded, checksum mismatches | 0 | 117 tiles, 0 mismatches; 0 differences to the Python decoder in 1 829 220 values |
| T2 lamp: green weight after make 10 / 50 / 90 % | plausible | 73 / 125 / 208 ms; after break 50 % at 18 ms, 10 % at 70 ms |
| T3 mean / max relative error (default, scalar, RGB weights) | 5e-4 / 3e-3 | 1.44e-4 / 5.00e-4, 1.54e-4 / 5.02e-4, 1.46e-4 / 5.00e-4 |
| T3 with the 16-bit target forced (worst mean and worst maximum of the four sets) | 5e-4 / 3e-3 | 2.69e-4 / 2.16e-3 |
| T4 glare off, max abs error, peak 1 / peak 4 | 2e-3 | 2.88e-4 / 6.23e-4 |
| T4 glare on, mean abs error relative to peak | 1e-2 | 3.03e-6 |
| T4 with the 16-bit target forced, peak 1 / peak 4 | 2e-3 | 9.38e-4 / 2.13e-3 (known limit, see below) |
| T5 canvas at 1:1 against `to_srgb8`, mean difference | 2/255 | 0.25/255, largest 1 |
| T5 HDR canvas: largest change of a midtone (0.02 to 0.25) between peak 1 and the HDR peak | 4 % | 3.07 % (64 186 such pixels) |
| E2E page: accumulation mean / max relative error | 5e-4 / 3e-3 | 1.44e-4 / 5.00e-4 |
| E2E page: canvas screenshot against numpy, mean difference | 2/255 | 0.25/255 at 1280 x 800, 0.20/255 at 1170 x 2532, 0.25/255 at 2560 x 1440; largest 1 |

What the controls and the loader do when they are pushed (same browser, three runs of the suite; the
loading cases run on the small three-tier test plate with shortened waiting times, the page cases on the
page as shipped). These numbers were taken while the development plate was installed; the same cases pass
on the baked plate:

| Check | Limit | Measured |
| --- | --- | --- |
| Second change after a new countdown target, and after a return to the tab (page, 16.7 ms frames) | one frame + 7 ms | medians 9 to 12.5 ms, largest 15 ms after the true boundary (before: up to 190 ms) |
| The same in the simulation: `setTarget()` at each of 999 phases; 10 s, 1 h and 3 d without `advance()` | never late | every boundary shown in its own millisecond (1 014 984 and 619 380 steps) |
| Changes of the picture within any one second while a control is hammered | 6 (3 flashes) | test strip 3, glare switch 3 to 4, fullscreen 2, exposure keys 5, exposure set by script every 5 ms 6; a held Enter key: one press |
| Requests to the engine for a plate, twelve clicks on a Quality key in 1.2 s, the plate failing every time | one per 350 ms | 5 requests, smallest gap 350.1 ms; the notice and the loading line come up at most 3 times in a second |
| A notice shown and taken away every 40 ms for 2.4 s | 3 appearances a second | 7 of about 58 came up, at most 3 in a second, at least 350.2 ms apart; after a pause a notice is there at once (0.2 ms) |
| Tap on each of the hidden corner keys (6 taps) | controls appear, nothing else | 0 presses by the waking tap, 6 of 6 by the next |
| Plate index stalls once (headers, then nothing), page as shipped | no "Loading…" for ever | loading line says why after 15.1 s, picture after 15.7 s; a server that never answers: message after 62 s (4 attempts) |
| Automatic choice, largest tier unreachable for a while (HTTP 503) | next best at once, tried again | next best tier on screen after 0.6 to 1.0 s; attempts 1.46 s and 2.76 s apart (delays shortened to 1.2 and 2.5 s), reported once; missing tier on screen 2.6 s after the server recovered, 0.09 s after `online` |
| Sound switched on with every sound file missing | not "Sound on" | "Loading the sound…", then the error notice and the marked key; "Sound on" 0.04 to 0.07 s after the network came back, with 11 of 11 files |
| Sandboxed frame without `allow-same-origin` | the page runs | runs, decoding on the main thread, without storage and fullscreen; when the server does not send the header, the message names the sandbox (28 to 44 ms after the load failed) |

## Files

    index.html            the page: a canvas, the root of the interface, a boot guard that reports in words
    manifest.webmanifest  web app manifest for the home screen; icons/ holds its icons and the tab icon
                          (the lit number panel, rendered by pipeline/scene like the plate)
    src/main.js           wiring: settings, engine, simulation, sound, interface, main loop, window.defconBoard
    src/engine/           the compositor (see src/engine/README.md)
      index.js              createEngine(): tiers, loading, weights, display settings, loss recovery, info
      backend-webgpu.js     WebGPU passes         backend-webgl2.js   the same passes on WebGL2
      shaders-wgsl.js, shaders-glsl.js, backend-common.js, plan.js, display-params.js, viewport.js
      manifest.js, tier.js, decode-pool.js, decode-worker.js, decode-job.js, png16.js, inflate.js, half.js
      bluenoise.js          dither mask (written by tools/make_bluenoise.mjs)
    src/sim/              the device: index.js (createSim), countdown.js, lamp.js, layout.js; no clock, no DOM
    src/audio/            Web Audio: index.js (createAudio), schedule.js, limiter.js, loader.js, wav.js,
                          assets.js (the table of files in audio/), measure.js (how the tests listen)
    src/ui/               the interface around the picture
      index.js              hit testing on the picture, keyboard, text alternative, placement of the sheet
      cluster.js            the three keys in the corner     sheet.js      the settings sheet
      status.js             loading line, notices, errors    diagnostics.js, resultcode.js   section 9a
      settings.js, store.js settings and their storage       loop.js       frames only while something moves
      limiter.js            how fast a control may change the picture (ramps, flash limit)
      loadguard.js          the note that a large plate is loading, and what the next page makes of it
      keys.js, layout.js, timefmt.js, dom.js, boot.js, ui.css
    plates/               the baked plates: index.json and one directory per tier (manifest.json, layers/)
    audio/                the sounds (48 kHz WAV) and their manifest, written by pipeline/audio/synth.py
    tools/serve.mjs       static server (sends Access-Control-Allow-Origin), also used by the tests (with
                          fault injection: delay, throttle, cut, stall, hang, replace)
    tools/run_tests.mjs   test runner
    tests/*.test.mjs      the test files (table above)
    tests/lib/            harness.mjs (TAP), browser.mjs (Chromium and server), reference.mjs + reference.py
                          (numpy references), resample.mjs (what the canvas must show), fixture.* (a small
                          multi-tier plate), bands.* (a small plate with layers split into bands),
                          png8.mjs, paths.mjs, python.mjs, engine-harness.html / .js
    tests/out/            pictures saved by the end-to-end check

`engine`, `sim` and `audio` do not import each other; `main.js` loads them dynamically, so a part that fails
to load is reported in words and the others keep working. Only `ui/` touches the DOM around the canvas.

## How a new plate drops in

The plates in `plates/` are the bake of the scene in `pipeline/scene/` (tiers `1k`, `2k` and `4k`; the 4k
tier is the one that is rendered, the other two are box-filtered from it). A new bake replaces them without
a change to the app:

    python -m pipeline.bake.bake assemble --tier 4k --work <dir> --plates app/plates
    python -m pipeline.bake.bake assemble --tier 2k --from-tier 4k --work <dir> --plates app/plates
    python -m pipeline.bake.bake assemble --tier 1k --from-tier 4k --work <dir> --plates app/plates
    python -m pipeline.bake.bake index    --plates app/plates 1k 2k 4k

1. `plates/index.json` (`emitter-basis-index/1`) lists the tiers; each tier directory holds `manifest.json`
   (`emitter-basis/1`) and its `layers/*.png`. Keep the tier named `1k`: the tests run on it. A layer whose
   PNG would be larger than 28 MiB is written as bands (several files one above the other, each a tile of
   the manifest): in this bake the fill light of the room in the 4k tier. The engine adds them up like
   any other tiles.
2. Nothing in `src/` or `tests/` names a plate size, a pixel position or an emitter count. The engine reads
   sizes, tiles, `safe_rect`, `regions` and `display` from the manifest and chooses the tier for the window
   and the memory of the device. `main.js` builds the simulation from the manifest's emitter ids and
   `defaults` (room lights, and the default of the "Sign backlight" setting: `defaults.sign`, 0 when absent).
   An emitter the simulation does not know keeps the weight `defaults` gives it (0 otherwise). `sim.test.mjs`
   checks that the plate has every emitter the device needs and that the first-run weights equal
   `reference_composite.default_weights`.
3. Every tile is checked against its checksum in the manifest while loading; a tile that fails is left out
   and named in the diagnostics rather than shown wrong.
4. Run `node app/tools/run_tests.mjs`. The references are recomputed from the new files. Then look at
   `app/tests/out/e2e-shipped-default.png` and `e2e-shipped-level1.png`: the board, the digits 03 00 22 34
   and the lit number panel must be there. (`pipeline/make_synthetic_plate.py` writes a stand-in plate in the
   same format for work on the app without a bake; its manifests say `"synthetic": true` and the diagnostics
   panel then names it "development plate".)

## Known limits and what was not verified

- All browser results come from headless Chromium 158 with a software rasteriser. Nothing here was run on a
  real GPU, in Firefox or in Safari, and no HDR display was available (HDR output was exercised with
  `?hdr=force` only). Frame pacing on real hardware is not measured.
- Putting the page on a home screen was not tried: that needs the page at an https address and a phone or a
  tablet. What could be checked here: the test (the manifest parses, its addresses are relative, the icons
  exist in the sizes it names and are opaque), and headless Chromium 158 itself, which reads the manifest of
  the page served from 127.0.0.1 without an error and names no obstacle to installing (DevTools protocol,
  `Page.getAppManifest` and `Page.getInstallabilityErrors`: both lists empty). Safari and Firefox were not
  asked, and the documents of the browser makers on what they require could not be read from the machine this
  was written on.
- A GPU that cannot blend into 32-bit float targets accumulates in 16-bit floats, as the specification
  prescribes. That passes T3 and T4 at peak 1, but not T4 at peak 4 in sRGB (2.13e-3 against 2e-3; P3 has
  1.73e-3). The baked plate has a rectangle of its own for almost every emitter, so the running sum is rounded
  to a half float after each of up to 116 draws; a 16-bit sum that is rounded a single time would give
  1.05e-3 (sRGB) and 8.45e-4 (P3) and meet the limit. Only a WebGPU device without `float32-blendable` on an
  HDR display is affected, and the error stays below one step of an 8-bit display (3.9e-3). The two cases
  are reported as `todo` with these numbers; details and the possible fix are in `src/engine/README.md`.
- Browser tests use the 1k tier (CPU budget), except the three page cases named above. Tier logic is
  tested on a small three-tier test plate and bands on a small plate that the plate writer splits; one
  case loads the installed 4k tier and compares rows of its sum with its texels. Pictures of the 2k and 4k
  tiers were not compared with numpy in a browser.
- While the 4k plate loads, the page and its decode workers need several hundred MB beside the GPU memory
  (690 to 840 MB measured with a synthetic plate of that size in the software renderer). On a slow line
  behind a server that sends files one after another, files of the 4k plate are asked for several times
  before they arrive; the plate still arrived in a simulation. Both are described in
  `src/engine/README.md` under "Known limits"; neither was measured with the baked 4k plate.
- The automatic choice of the plate size on phones and tablets is a rule set at a desk (no plate above
  4 megapixels unless the device reports 8 GB) and a budget from arithmetic (the engine's memory estimate),
  not from devices: no phone or tablet was available, so neither the 2k plate nor the 4k plate was ever
  loaded on one here. What browsers report there (`navigator.deviceMemory`, `userAgentData`, the user agent
  text, the main pointer) was not checked on devices either.
- The load guard was tried in Chromium by ending the renderer of a page (`chrome://crash`), not on a
  phone that closes a tab for its memory. It needs `localStorage`: where a page has none (a sandboxed
  frame, some embedded viewers) nothing is noted, and the page then starts the same way every time. It
  sees a page that ends while the plate loads, not one that ends later; and of two pages that load a large
  plate at the same time, the one that arrives or leaves first takes the note away for both. Without Web
  Locks a second page that is opened while the first still loads takes the first one's note for a failure
  (it then starts at 2k and says so).
- Midtones change a little with the HDR peak, because the shoulder of the display transform depends on the
  peak at every level (specification, section 5): 0.18 is rendered as 0.17715 at peak 1 and 0.17982 at peak 4
  (+1.5 %), a pixel at 0.25 moves by about 3 %. The page equals the numpy reference; the gate (T5, HDR case)
  allows 4 % of the level between 0.02 and 0.25 and measures the change on the plate. See
  `src/engine/README.md`.
- The sound key needs two presses to switch off a sound whose files could not be loaded (the first asks
  for the files again). The retries of the engine for a plate that could not be loaded stop for damaged or
  missing files and for a plate that does not fit into GPU memory: those wait for a press of a Quality
  key.
- On the software rasteriser the main thread of the page stands still once for 3 to 7 seconds about a second
  after the first frames (no script is running; timers, messages and animation frames all pause). The
  controls then hide later than 3 s after the last input. On a loaded page the delay is exactly 3.0 s.
