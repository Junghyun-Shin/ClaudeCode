# DEFCON board: physical specification

Source: two film frames supplied by the user (kept locally in `ref/`, not committed). Both are oblique views
(frame 1 from 40 degrees below, frame 2 from 40 degrees to the right and 17 degrees below), so the front view
is reconstructed. Method: the 244 lit LED dots in the two frames were detected and assigned to their lattice
positions (`pipeline/metrology/led_lattice.py`), one plane homography per frame was fitted
(`led_homography.py`, reprojection RMS 1.0 to 1.7 px), and both frames were rectified into the LED plane
(`rectify.py`). Everything below is read from those rectified views.

Marks: [M] measured from the rectified frames, [I] inferred (not visible or not resolvable).

Board coordinates: unit = one LED pitch (P). X right, Y down, Z into the wall. Origin = centre of the top-left
LED of the first digit. The LED emitting surfaces define Z = 0.

## Verified facts

- LED lattice: equal pitch in X and Y (ratio 0.998 from frame 2; frame 1 is too weak in perspective to decide,
  free fit 1.20, constrained fit residual equal). [M]
- Digits are upright: lattice columns are parallel to the housing rails within 0.3 degrees. The apparent
  italic slant in the frames is perspective. The label lettering is upright as well. [M]
- Each digit is 4 x 7 LED positions, 20 LEDs, 7-segment arrangement; corner and junction LEDs light when any
  adjacent segment is lit ("0" = 18 dots, "1" = 7, "2" = 16, "3" = 16, "4" = 13). [M]
- Digit spacing inside a window 6.09 P, window to window 18.85 P (regular model); individual digit origins
  deviate by up to 0.3 P: 0, 5.985, 18.541, 24.719, 37.711, 43.924, 56.741, 62.828. [M]
- The front faces of the countdown unit, the sign and the number panels lie within about 1 P of one plane;
  the wall sheet is about 5 P behind it (two-view parallax). [M]
- Vertical positions far from the LED rows (sign, number panels) carry about 3 % uncertainty: the two frames
  disagree by that much when extrapolated. Frame 1 values are used; they make the number panels square. [M/I]
- Absolute scale is not recoverable. P = 20 mm is assumed (unit 1.51 m wide). Cosmetic only. [I]

## Countdown unit

| Item | Value (P) | Mark |
|---|---|---|
| Outer front | X -4.75 .. 70.65, Y -8.05 .. 10.4 (75.4 x 18.45), read on the face plane (next row); this is the box of the model. Read in the LED plane it is Y -8.2 .. 10.0 | M |
| Heights on the face | everything on the face (labels, windows, lamps, strips) is read from both frames rectified onto the face plane Z = -0.42, where the two frames agree within 0.1. Rectified in the LED plane, frame 1 puts it all 0.37 too high (frame 1 shifts by 0.88 per P of depth, frame 2 by 0.49) | M |
| Module cells | 4 cells of 18.85; rails centred at X 13.97, 32.94, 51.88, 0.7 wide, Y -7.35 .. 9.7. Bare mottled metal from the top down to Y 4.1 .. 5.5 (model: 4.8, ragged), painted below: both frames read 0.05 .. 0.08 at Y -1.5 .. 3.5 and 0.012 .. 0.025 near the top | M |
| Front face plane | Z = -0.5 (rails, strips); face paint Z = -0.42, bluish slate: beside the windows frame 1 reads sRGB (32 .. 33, 37 .. 39, 40 .. 42), linear R/G 0.74 .. 0.83 and B/G 1.17 .. 1.20, and B/G 1.34 times that of the bare strip next to it (model: paint 0.0427, 0.0510, 0.0637 linear, which renders R/G 0.83 .. 0.84, B/G 1.20 .. 1.21 there). Below the windows frame 1 reads neutral (39 .. 47, 36 .. 46, 36 .. 45; R/G 0.95 .. 1.19), on the face sheet and on the access panels alike; the bare strips turn from cool to warm down the unit in the same way, so this is taken to be the light and the model has one paint | M (one paint: I) |
| Top strip | Y -8.05 .. -7.35 on the face plane, over the whole width, in front of the rails. The dark paint of the band below it (0.005 .. 0.007 where it is left), worn to bare metal along the lower edge: a thin rough light line (frame 1 0.012 .. 0.025 over the lowest 0.3) that takes most of the height at X 13 .. 18 and X 33 .. 51 (0.011 .. 0.017 over the upper half) and thins out towards both ends. Means over the four cells in frame 1: 0.0098, 0.0099, 0.0147, 0.0076 (model 0.012, 0.011, 0.016, 0.009); frame 2 shows the same pattern | M (same paint as the band: I) |
| Band above the labels | Y -7.35 .. -6.03, a darker paint, blue-black: sRGB (13 .. 14, 18 .. 20, 23 .. 25) and 0.005 .. 0.007 in frame 1, 0.004 .. 0.006 in frame 2, 0.35 to 0.45 of the face below. The model's paint (0.0073, 0.0148, 0.0215 linear) renders (17, 22, 25): the bare strips next to the band are bluish in frame 1 as well (R/G 0.78, B/G 1.10 at Y -6 .. -2 against 0.90, 0.88 at Y -1 .. 4), so the rest of the blue is taken to be the light. Its height is the same in both frames and the strip above it does not shift against it, so it lies on the face: neither a shadow nor the underside of a hood | M (that it is paint: I) |
| End strips | 0.5 wide (model 0.6), each one sheet with worn paint whose ends are ragged. Right: dark paint above Y -2.7; bare below, at 0.4 of its full tone down to Y 1.5 (frame 1 0.033 .. 0.040) and full from Y 3.6 (0.087 .. 0.099); frame 2 has the same two tones (0.05 .. 0.06 and 0.12 .. 0.135). Left: bare and dull above Y -3.2, where it ends in a ragged point (frame 1 0.012 .. 0.016 and 0.028 at the point, frame 2 0.021 .. 0.035; the model sets it at 1.5 times the level of frame 1, as its painted neighbours are 1.3 to 1.85 times theirs under the model's light); painted like the face from there to Y 6.9 (0.7 .. 0.9 of the face beside it); bare and pale below (frame 1 0.05 .. 0.07 at Y 7 .. 7.5 and 0.10 from 8.5 down, 1.6 times the lip beside it; dull in frame 2) | M |
| Label plate (black) | 17.1 x 4.3, centred in the cell, Y -6.03 .. -1.73; a black sheet (0.003 .. 0.004 in frame 1) whose letters are translucent | M |
| Label text | DAYS, HOURS, MINUTES, SECONDS; cap height 3.3; width of the ink 8.5 / 10.3 / 16.2 / 15.8 (frame 1: 8.57, 10.35, 16.20, 15.80; frame 2: 8.42, 10.27, 16.25, 15.85); stems 0.43 .. 0.55, bars 0.45 .. 0.50, ink covers 0.40 .. 0.48 of the word's box; MINUTES sits 0.22 higher in its plate than the others. Upright condensed squared sans. Closest open font: Saira Condensed Medium with the horizontal bars thickened by 0.09, each word stretched to its measured width (imaged like the frames: stems 0.43 .. 0.50, bars 0.48 .. 0.50, cover 0.43 .. 0.45) | M (font: I) |
| Label light | the letters are lit from behind: brightest in the middle of each plate, falling to 0.35 .. 0.5 at the ends of the long words (frame 1 along MINUTES, eleven steps: 0.097 0.156 0.195 0.243 0.271 0.284 0.274 0.247 0.220 0.173 0.140), cream white (R/G 0.90 .. 1.08, B/G 0.63 .. 0.88), SECONDS 12 % dimmer; frame 2 shows the same shape at 0.82 .. 0.88 of the level. Model: one tubular lamp 10 long in a white box behind each sheet, as deep as the housing allows (emitter `label`). The HOURS lamp ends 1 short on the right: in frame 1 its bar reads 0.193 and 0.146 at 3.5 and 4.9 right of the middle against 0.212 and 0.181 on the left (model 0.211, 0.137 and 0.227, 0.175). The letters of DAYS, HOURS and SECONDS pass a warmer light than those of MINUTES (frame 1, middle of the bars: R/G 1.17, 1.10, 1.09 against 1.05, B/G 0.59, 0.61, 0.59 against 0.66), so every sheet has its own tint (`LABEL_TINT`; model R/G 1.15, 1.09, 1.08 and 1.04) | M (lamp, box and tint as the cause: I) |
| Window (smoked glass) | 13.7 x 8.3, centred in the cell, Y -1.03 .. 7.27; the paint of the face runs to the opening, there is no frame around it | M |
| Digit module behind the glass | a light grey satin face 4.34 x 7.0 behind each digit (X -0.67 .. 3.67 from its first LED column, Y -0.5 .. 6.5), 0.31 behind the LED tips: each digit sits on a lighter tile (frame 1: 0.013 against 0.005 .. 0.007 around it) with a dark gap between the two tiles. Frame 1 puts the edges of the tiles 0.3 higher; the model keeps them centred on the digit | M (depth and height: I) |
| LED | round domed red diffused, diameter about 0.62 P, orange-red core. An unlit one is level with the tile around it and has its colour, so the grid of unlit LEDs does not show in the frames: far from lit LEDs the dome reads 1.02 of the tile in frame 1 and 1.05 in frame 2 (red 1.04 and 1.02 of the tile's). Model: a pale resin dome, linear (0.82, 0.79, 0.80), soft sheen; it reads 0.95 .. 0.98 of the tile in frame 1, 0.96 in frame 2 and 1.10 in the front view (the dome shades itself when seen from the side) | M |
| Indicator lamps | DAYS: red, green, blue at X 0.25, 4.5, 9.0; SECONDS: one amber-brown at X 60.95; all at Y 8.63. Nearly black tinted glass domes in a thin black bezel, outer diameter 1.65 .. 1.7 (21 to 22 pixels in frame 1); all unlit in both frames. Frame 1: mean 0.008 .. 0.012 over a dome (a third to a half of the face around it), median 0.006 .. 0.007, one small glint each (peak 0.03 .. 0.05) in the colour of the glass. Lit look: a filament behind the glass, seen as a hot core in a glow that falls off to the rim, with a little of its light on the bezel and on the face around it | M (lit look: I) |
| Screws | heads of diameter 0.18, only where the frames show them: rails and end strips at Y 1.0 and 7.17; under the windows at Y 7.12 (X 18.3, 21.6, 37.8, 41.1, 46.0); either side of each DAYS lamp at +-1.35; along the lip at X -3.8, 2.4, 8.4, 13.4, 21.6, 29.8, 37.9, 46.4, 49.4, 59.5, 69.7; on the face at (13.4, 7.17) and (54.7, 8.58) | M |
| Bottom lip | Y 9.7 .. 10.4, one sheet. Worn bare metal under DAYS, from the left end to X 14 (dull: frame 1 0.04 .. 0.065), and under SECONDS, from X 53.8 to the right end (0.073 .. 0.096); painted between (0.013 .. 0.027); the two ends of the paint are ragged. The bare metal is dirty: olive blotches and dark specks, more uneven under DAYS (from one quarter unit to the next 17 % of the mean in frame 1, 12 % under SECONDS) | M |
| HOURS / MINUTES lower panel | outlined access panel Y 7.7 .. 9.4; maker's label on MINUTES at X 35.4 .. 39.0, Y 7.8 .. 9.0: a faint pale print, a small mark above two lines of text (wording and mark made generic). The lower edge of the panels shows as a dark line in both frames; the panels stand 0.06 off the face | M (wording and stand-off: I) |
| Housing depth | about 3 | I |
| Tubes the unit hangs on | X 3.92 and 61.7, diameter 0.88; see Wall and mounting | M |

## DEFCON sign

| Item | Value (P) | Mark |
|---|---|---|
| Outer frame | X 16.6 .. 49.4, Y 13.15 .. 19.75; frame 0.45 thick, olive grey, plain paint (no bare metal shows in the frames) | M |
| Face | painted red, lit from the front (see Light); cream white letters DEFCON, cap height 4.6, text X 19.2 .. 46.8; upright bold grotesque (FreeSans Bold as stand-in) | M (font: I) |
| Red field | thinned towards its pale ground in soft blotches a few P across, least at the top and most along the bottom edge and around the middle: in frame 1 G/R (display-linear) is 0.10 .. 0.23 in the strip above the letters and 0.19 .. 0.49 in the strip below them, with R 0.20 .. 0.27 above and 0.24 .. 0.33 below | M (that it is the red coat thinning: I) |
| Frame below | open frame X 16.6 .. 49.4, Y 20.12 .. 24.25 in the plane and paint of the panel frames (Z 0.2 .. 0.6), members 0.35, post at X 32.65 .. 33.15; in frame 1 the members read as bright as the top members of the panel frames, the lower one lies directly on them, and the two bays are dark: the wall shows through | M (depth 0.4 and Z: I) |

## Number panels 5 4 3 2 1

Five square panels, left to right 5, 4, 3, 2, 1. Outer X from -0.5, pitch 13.4, each 13.1 wide; Y 24.3 .. 37.4;
olive grey frame 0.45 (0.40 to 0.51 in frame 1), plain dull paint; matte black face; the numerals are pockets
(stroke about 1.45) sunk into the face, floor and walls of one white translucent material, lit from behind when
active, pale blue-grey when unlit. Lit in both frames: 3. [M]

| Item | Value (P) | Mark |
|---|---|---|
| Depth of the pockets | 0.22: frame 2 (39 degrees from the right) shows the unlit strokes narrower than frame 1 by 0.235 x the tangent of its view angle (eight strokes, scatter 0.045); the upper edges of the unlit pieces are soft over 0.36 .. 0.50 in frame 1 and 0.40 .. 0.44 in frame 2 (the shadow of the upper rim), their left edges over 0.38 .. 0.55 in frame 2 (the left wall), the opposite edges sharp (0.14 .. 0.27) | M |
| Face | front 0.05 behind the front of the frame (the strokes lie 0.13 +/- 0.1 behind the frame fronts in frame 2) | M, weak |
| Walls of the pockets | the material of the floor: the lit 3 has equally sharp edges all round (0.11 .. 0.17) and narrows by only 0.07 .. 0.11 in frame 2, so its walls glow with it; unlit strokes are as tall in frame 1 (from below) as in frame 2 (level), so the upper walls are not dark either | M (that they are one material: I) |
| Face | matte black, no mirror image of any lamp in either frame; sRGB luminance 25 .. 33 in frame 1 | M |
| Joint between neighbours | a strip in the frame paint 0.15 behind the frame fronts, lit by the room only: in frame 1 the joints read as dark as the faces (sRGB luminance 32 .. 34 at 4/3 and 2/1), not black; their width there is 0.22 .. 0.30 (0.10 .. 0.16 at 5/4), 0.30 in the model | M (what closes the joint: I) |

Frame 1 also shows thin straight bright lines on the unlit numerals at two heights (Y 25.2 .. 25.7 and 29.7 ..
29.9, 0.3 wide, across panels 5, 2 and 1, also across the diagonal of the 2) and none in frame 2: mirror images
of narrow lights about 36 degrees above the horizon in a smooth sheet. The rig has no such lights, and its key
lamp would mirror in the foot of the 4 instead, where the film shows nothing; the numerals are therefore
modelled without a mirror coat. [M lines; I what they are]

The numeral material is 65 % translucent, 35 % diffuse (it was 50 : 50 under a mirror coat, whose back threw the
light of the lamps back into the box); its colours are set so that the lit 3 keeps its level (patch "panel 3
numeral") and the unlit numerals the colour of their bodies in frame 1, sRGB about (50, 66, 75). The patches
"panel 5 numeral" and "panel 1 numeral" take the brightest tenth of each face, in the film the brighter parts
of the numerals with their mirror lines, and read 0.79 and 0.82 on bodies of that colour. [fit; the reading of
the two patches: I]

Glyph polygons (panel-relative, x from the panel's left outer edge, y from its top outer edge), traced from the
rectified frame 1 and regularised; see `pipeline/scene/glyphs.py`.

## Wall and mounting

The board hangs in front of a wall of perforated steel sheets. Everything here is read from frame 1 near the
middle of the picture and checked in frame 2. [M unless marked]

| Item | Value (P) |
|---|---|
| Wall plane | Z = 4.8 + 0.065 (Y - 17.5): the wall leans back by 3.7 degrees toward the bottom |
| Sheet rows | four rows, separated by horizontal channels with centre lines at Y -10.5, 18.02 and 42.5 |
| Sheet seams (X of the gaps) | top and third row 17.63 .. 19.22 and 52.23 .. 53.67; second row 8.93 .. 10.22 and 61.22 .. 62.70; bottom row -16.57 .. -15.48 and 34.93 .. 36.00 |
| Rim of every sheet | a flat member 0.45 wide (flat-topped profile, 0.45 to 0.50 wide at half height, in both frames), standing 0.30 proud of the sheet, its sides reaching 0.20 behind the face of the sheet (frame 1 sees 0.4 of the underside from 37 degrees below; how far it goes on behind the sheet is not seen [I]); lighter neutral grey paint with a satin sheen, uneven along a level rim and slight on the upright members; rim centres 1.45, 1.80 and 1.92 apart across the three channels |
| Bar inside every channel | 0.4 high, right under the upper rim, its face 1.3 behind the front of the rims, light warm grey (brownish in frame 2, sRGB 23, 22, 20; less blue than the sheets in frame 1) |
| Clamp plates | 1.45, 1.70 and 1.85 wide at the top, middle and lower channel, reaching 0.5 beyond both rims (2.9, 3.25 and 3.37 high; measured 2.75, 3.0 to 3.2 and 3.3), 0.2 thick, with a round bolt head 0.64 across in the middle, painted like the plate (13 to 15 px in frame 2, 5 to 6 px in frame 1): top and bottom channel at X -24.3, -3.45, 9.1, 22.4, 50.9, 62.75, 81.4, 93.1; middle channel at -19.1, 5.75, 65.8, 89.9. One more plate, 3.3 x 1.65, lies across the upright seam of the bottom row at X -16.03, Y 53.2 (frame 1; its upper edge shows at the lower edge of the front view) |
| Caps across the seams of the second row | 3.2 x 0.3 at Y 11.65, X 9.57 and 61.96 |
| Slots | clusters of 2 x 2 slots with round ends (each slot 0.56 x 0.21, 0.26 apart in a row, the rows 0.12 apart: a cluster 1.38 x 0.54), cluster pitch 2.40 x 1.60, centred in every sheet; the sheet is pressed in around every cluster (depth 0.025 [I]) |
| Tubes | two vertical tubes, diameter 0.88 (11.7 to 12.2 px in frame 1), axis at X 3.92 and 61.7, Z 1.4, from above the picture through the unit down to the top of the number panels; under the unit each sits in a block twice as wide as the tube and 1.3 high (frame 1; modelled round [I]); neither frame shows a collar above the unit or at the panels |

How well this is known:

- The depth of the wall comes out differently by three methods (shadows of the unit and of the number panels:
  4.3 at Y 12 and 6.8 to 7.1 at Y 41; vertical parallax of the rims between the frames: 3.4 at Y -11, 5.4 at
  Y 17.5, 7.6 to 8.8 at Y 41; lateral parallax of the seams: 4.3 at Y 14 and 6.2 at Y 45). One leaning plane
  is used; it is within about 0.5 P of all of them.
- The camera model is a pinhole without lens distortion. Lines that should be straight bend in the rectified
  frame 1 by up to 1.5 P at the lower left corner of the picture, and the two frames disagree by about 3 % on
  heights far from the LED rows. Positions of the rims are taken near the middle of the picture; toward the
  edges of the plate they are good to about 1 P.
- The bar inside the channels is triangulated: frame 1 (which sees the middle channel from 37 degrees below)
  shows it just above the lower rim, frame 2 (from 11 degrees below) just under the upper rim. Both fit a bar
  about 1.2 to 1.3 behind the rims; with that depth it also sits at the right height in the lower channel of
  frame 1, which was not used to place it.
- The sheets have not aged alike. Tone of each sheet relative to the common paint, from frame 1: second row
  0.86, 1.20, 0.98; third row 1.12, (hidden), 1.20; top row 1.20, 0.97, 0.75; bottom row: the middle sheet
  is 1.40 near its top and 0.78 lower down. Sheets or parts that no frame shows are my choice. [M / I]
- What is behind the gaps between the sheets is not resolved by the frames (dark in frame 2, dim in frame 1).
  A dark back wall 1.4 behind the sheets is my choice. [I]
- The slots are fitted to the mean of 88 to 117 clusters of the right wall in frame 2 (19 to 23 px per P;
  clusters stacked on the phase of their grid; model: four slots with round ends, blurred): length 0.55 to
  0.56, height 0.20 to 0.24, 0.80 between the centres of the two slots of a row, 0.31 to 0.33 between the
  rows, ends round (square ends leave 2.5 times the residual). The same procedure returns the values of a
  render within 0.02. Frame 1 is too soft for it. The pitch comes out as 2.27 to 2.57 x 1.52 to 1.62 in five
  regions of the two frames, which is the scatter of the cameras; 2.40 x 1.60 is kept. [M]
- The surface of the sheets. In the pool of frame 1 the luminance of a sheet between the slots varies by 3 to
  5 % (standard deviation of the logarithm) in every octave from 0.3 to 10 P, without a direction; the darkest
  5 % of its pixels are at 0.76 and the brightest 5 % at 1.13 of the median, and the paint is greener than
  neutral (linear R : G : B = 0.73 : 1 : 0.88 under the lamp). Modelled as one paint with a mottle over these
  scales, dark stains and a few light scuffs: the render has 2.2 to 3.8 % per octave and the same quantiles
  (0.76 and 1.16), and outside the pool both have 2 to 3 % below 1.2 P. The finer half of the contrast in the
  pool is therefore probably not paint but sheen on a fine relief, which the model has only in part. Under
  the raking light of frame 2 the sheets are visibly pressed in around every cluster, with upright bands at
  the pitch of the cluster columns and fine level creases beside the clusters; depth (0.025) and shape of
  that relief are my choice. [M statistics and colour, I relief]
- The rims. Across a channel frame 1 shows, from the top: the flat front of the upper rim (flat-topped, 0.45
  to 0.50 wide at half height), its underside as a bluish tail 0.4 long, a dark gap, the bar as a faint ramp
  and the flat front of the lower rim. A half-round front gives a peak half as wide and a lower rim half as
  bright; it was tried and dropped. Along a rim the level changes by about a third over 4 to 8 P, on both
  rims of a channel alike; modelled as uneven sheen of the rim paint. [M, I cause] The upright rims at the
  seam of the bottom row read 0.3 to 0.45 of the level rims next to them in the pool of frame 1 (sRGB 38 to 45
  against 64 to 88) and like them outside the pool; modelled as the same paint with little sheen on the
  upright members. [M levels, I cause] The colour of the paint is read where there is no sheen: the upright
  rims are sRGB 38, 45, 47 in frame 1 (render 37, 44, 46), a little bluer than the sheet beside them, which
  makes the paint a neutral grey. The sheen of the level rims in the pool is bluer in frame 1 (linear B : G
  1.03 to 1.11) than in the render (0.81 to 0.83), where it has the colour of the wash lamp. [M]
- The clamp plates read differently at the three channels: 1.43 to 1.57 wide at the top channel (both
  frames), 1.60 to 1.80 at the middle one, 1.77 to 1.90 at the lower one (frame 1); 2.75 high at the top
  (frame 2), 3.0 to 3.2 at the middle (both frames), 3.3 at the lower channel. The bolt head is round and as
  dull as the plate. [M] The model follows these readings. They are sizes on the fitted wall plane: the slot
  pitch read the same way scatters by 5 to 10 % between regions (2.16 next to the top channel in frame 2),
  so plates of one size, about 1.7 x 3.1, are not excluded. [I that they differ]
- The tubes. Across a tube in the pool frame 1 shows a smooth profile 6.5 to 7 px wide at half height on a
  tube 11.8 px wide (peak sRGB 46 to 57), its peak 2.6 to 5.5 times the wall beside it, while above the unit
  the tube is as dark as the sheets (1.1 to 1.6). A matt cylinder would be 10 px wide at half height, a satin
  one 4 px. Modelled as a dark paint with a broad sheen (albedo 0.054, roughness 0.65, specular level 1.8):
  5.5 px wide at half height, peak 47 to 61, and about twice too bright above the unit. A matt mid-grey paint
  that matches the pool would be 3 to 4 times too bright there. More likely the key lamp itself lights the
  tubes between the unit and the panels, which the shuttered lamp of the rig does not; with that the paint
  would be dark and matt. [M profile, I paint]

## Light, colour and materials (calibrated against the frames)

Method: every lamp of the rig is rendered into its own light group from the two reference cameras
(`pipeline/scene/render.py --split-lights 1`), the weighted sum is developed with the display transform and
compared with the frames on matched patches in board coordinates (`pipeline/scene/calib.py`,
`pipeline/metrology/patches.py`). Values below are display-linear luminance ratios render / reference; 1.00
is a match.

The two frames are not lit alike. With the rig fitted to frame 1, frame 2 shows the wall beside the unit at
0.38, the wall below at 1.7 to 1.9, the panel frames at 2.1 to 2.7 and the dark window glass at 1.6 to 2.0,
while the unit itself agrees better (labels 1.16 to 1.30, rails 0.97 to 1.11). In frame 2 the pool of light
on the wall sits higher and further right. Frame 1 is the lighting reference; frame 2 is used for geometry,
for the LED dot profile and for the halo on the glass. [M; the choice of frame 1 is mine]

Rig (`pipeline/scene/build.py`, `RIG`):

| Light | What it is | Constrained by |
|---|---|---|
| `key_pool` (emitter `room.key`) | warm spot in front of the board, 8 degrees to the left and 27 degrees up, shuttered to the unit, the sign and the number panels | frame 1: labels, rails and sign are lit warm; the shadows on the unit [M] |
| `wall_wash` (emitter `room.key`) | a second lamp at the same place that lights the wall and what hangs in front of it, below a straight upper edge | frame 1, see below [M] |
| `fill_room` (emitter `room.fill`) | the room as a dome: dark above the eye line, cool and brighter below | level and colour of the unlit wall, what the glass and the glossy faces mirror [M level, I distribution] |

Direction of the lamps. Three things in frame 1 give it independently, within about two degrees: the shadow
of the unit on the wall (the lit wall begins 2.4 P below the unit: elevation 26 to 28 degrees), the shadow of
the number panels (the wall is dark down to the lower channel) and the shadows of the two tubes (a dark band
to the right of each tube: azimuth 8 to 9 degrees from the left). A compact lamp between about 31 and 44
degrees of elevation would show as a mirror image in the glossy number panels in frame 1, which it does
not. [M]

The pool on the wall. Its upper edge is straight and slightly slanted (wall plane: Y = 13.1 - 0.0218 X, soft
over 0.3 P), it is nearly twice as bright right of the sign (a patch around X 60, Y 15) and fades beyond the
right end of the unit. These are properties of the lamp that the frames show but do not explain (barn doors,
a second lamp); they are modelled as a mask on the lamp. In the pool the wash gives about half of the light
on a sheet, the dome the other half. [M shape, I cause]

The shutters are masks in the lamps' own shaders, tested where each ray crosses the plane of the opening.
Cycles' light linking gives the same picture but, measured here, makes the other lamps 1.6 to 1.7 times too
bright on the linked objects in their light groups, which would break the linear sum the plate relies on.
For the same reason the lamps behind the numerals are emitting meshes, not point lights.

Gloss of the wall paints. Frame 1 looks at the wall within 5 to 10 degrees of the mirror direction of the
lamps, so the sheen of a paint shows in the pool and not outside it. On the patches of the table below,
outside the pool the clamp plates and the tubes read like the sheets (1.0) and the rims 2.4 times as bright;
inside it the plates and tubes read 2.2 to 2.8 times and the rims 3.9 to 4.0 times the sheets (denser
sampling along the rims gave 1.4 to 2 outside and 3 to 5 inside). Along a level rim in the pool the peak
changes between sRGB 43 and 88 in patches 4 to 8 P long; the upright rims of the bottom row read 38 to 45
there. That fits one dark paint, matt to satin on the sheets and satin on the plates, a dark paint with a
broad sheen on the tubes, and a lighter satin paint on the rims whose sheen changes along a rim (specular
level 0.8 to 2.7 with roughness 0.56 to 0.42) and is slight on the upright members (0.25 to 0.7). A glossier
rim paint (roughness 0.3 and 0.36) was too bright near the mirror direction and too dark away from it, and
uneven roughness alone leaves the rims even, because the lobes of a rough and of a smooth paint cross at the
angle frame 1 looks from. [M ratios, I paints]

Blacks. The darkest pixels of frame 1 are not black: the 0.01, 0.1 and 1 % points of its luminance are
0.0007, 0.0012 and 0.0018 (frame 2: 0, 0.00004, 0.00013). The fit takes frame 1 as it is, so this veil, about
a quarter of the level of the unlit wall, is part of the matched picture. [M; keeping it is my choice]

Fit of frame 1 (gains of key, wash and dome and their colours free, 9 parameters): RMS log error 0.28.
Result with the fitted values folded into the defaults:

| Patch | Ratio | Patch | Ratio |
|---|---|---|---|
| label text DAYS / SECONDS | 0.99 / 1.01 | sign red left / right | 1.22 / 1.18 |
| label plates | 1.39 | sign letters | 1.05 |
| cell paint, three places | 0.73 / 0.86 / 1.11 | numeral 3 (lit) | 0.88, corrected afterwards |
| rails 2 / 3 | 1.09 / 1.06 | numerals 5 / 1 (unlit) | 0.85 / 1.00 |
| window glass, dark | 0.67 | panel black 5 / 2 | 1.03 / 0.71 |
| unit lip | 1.18 | trim left / right | 1.33 / 0.62 |
| wall outside the pool: right / above / left | 1.06 / 1.03 / 1.00 | wall in the pool: left, two places / right | 0.88, 1.03 / 0.96 |
| rims in the pool: left / right | 1.09 / 0.75 | rims outside the pool | 1.15 |
| tubes in the pool: left / right | 1.00 / 1.00 | tube outside the pool | 1.87 |
| clamp plates in the pool | 0.87 / 0.92 | clamp plate outside the pool | 1.13 |

Not matched, and left so: the top of the sign frame (1.59) and of the frame below the sign (0.64), one panel
frame that lies in a local shadow in the frame (3.2), the rims at the far lower left (0.45; that is where the
rectified frame is bent, so the patch does not sit on the rim). The four rows of the wall, the rims, the
tubes and the clamp plates were measured again after their materials were reworked (lamps unchanged); the
sheen of a rim is uneven by design, so a rim patch can sit on a dull or on a clean stretch, and the tube above
the unit is the price of a tube that is lit across its width in the pool (see Wall and mounting). The tonal
spread of a sheet between the slots (5 % point / median) is 0.75 to 0.87 in frame 1 and 0.73 to 0.86 in the
render; how dark the slots read against the sheet agrees once the render is blurred like the frame (0.6 to
0.75).

LEDs. Red 5 mm lamps, modelled as a lens with an emitting chip (`mat_led`: core share 0.25, falloff power 2.1,
beam 0.8). Dot profiles measured over all lit dots, display-linear, after the camera blur fitted per frame:

| | Frame 1 | Render | Frame 2 | Render |
|---|---|---|---|---|
| centre R | 0.661 | 0.670 | 0.357 | 0.348 |
| width at half height (P) | 0.57 | 0.59 | 0.47 | 0.50 |
| R flux within 0.95 P | 0.461 | 0.462 | 0.164 | 0.166 |

Frame 2 needs the LEDs at 0.38 of their frame 1 level relative to the key: in that shot they are 2.6 times
dimmer or the key is brighter. The product uses the frame 1 level. Without the camera blur the dot centres of
the render read 1.3 times the frame's (patch table of `calib.py`). [M; choice mine]

Window glass: grey tint 0.18, haze 0.18, dust 0.03. The haze is what spreads a faint red halo around each lit
LED. Red excess over the glass against distance from the nearest lit LED, display-linear:

| Distance (P) | 0.7 | 0.9 | 1.15 | 1.45 | 1.8 |
|---|---|---|---|---|---|
| frame 1 | 0.034 | 0.017 | 0.009 | 0.005 | 0.003 |
| frame 2 | 0.0055 | 0.0021 | 0.0011 | 0.0003 | 0 |
| render as frame 2 | 0.0067 | 0.0030 | 0.0012 | 0.0005 | 0.0001 |
| render as frame 1 | 0.015 | 0.007 | 0.003 | 0.001 | 0 |

The haze was set so that the render matches frame 2 while the faces of the digit modules were still dark
(measured again the same way, the render rows were then 0.0057 0.0028 0.0014 0.0008 0.0001 and 0.013 0.007
0.004 0.002 0.001). The light faces catch some of the light of a lit LED next to it, which raises the first
two columns; the haze is unchanged. Light that meets the pane from behind (LED light on its way out, room
light on its way back from the modules) is reflected by Schlick's formula for an air-glass surface: Cycles'
Fresnel node takes the back of this single-surface pane for the inside of solid glass and mirrors everything
beyond 42 degrees back into the cavity, which made the inside of a lit zero read sRGB (64, 23, 23) on a light
module face where frame 1 has (37, 25, 27); it now reads (34, 27, 27). [M]
Frame 1 shows the same shape at about twice the amplitude;
frame 1 is also the blurrier frame, and its darkest pixels sit at about 0.0012 (frame 2: 0.0001), so I
attribute the rest to the camera (diffusion or lens flare), not to the glass. [M; attribution I]
A wide glare lobe in the display transform would also fit the dots, but it lifts the black label plates to
4.6 to 7 times their reference level, so it was rejected.

Other materials: label sheets matt black (roughness 0.85) with translucent cream letters; face and strip paint
dark slate with mottling and no chips (the frames show continuous wear, no white flecks); rails, right end
strip and the lip under DAYS and SECONDS bare metal with mottled grime; panel faces matte black with the
numerals sunk in as pockets of white translucent material (see Number panels); sides of the sign box and of
the panel boxes a neutral dark satin paint (their undersides read sRGB about (12, 20, 28) in frame 1, in the
cool light of the room); the lit numeral is warm white (lamps behind, colour 1.161, 0.970, 0.633 in Rec.2020
linear). [M colours, I detail]

Number panels. Nine small lamps in a white box 2 P behind each face. Only the lit 3 is seen in the frames.
The lamp layout is my choice, made so that the five numerals light about equally: mean brightness of the lit
numeral relative to 3 is 0.84 (5), 1.10 (4), 1.01 (2), 0.80 (1); with four lamps it was 0.81, 1.14, 0.99,
0.64. [I]

Sign. In both frames the red face has the colour and level of a painted face under the key light (sign red
1.21 to 1.26, letters 1.05, with no light of its own). The plate still carries a `sign` emitter (tubes behind
the face) as an option; its default weight is 0. [M; that it is not backlit is my reading]

Default emitter strengths (`DEFAULT_VALUES`): room.key 155.4, room.fill 150.1, led 6.6, level 7.2 (raised by
11 % after the table above, where the lit 3 read 0.88), sign 6.0, label 1.8 (set on the profile of the label
text in frame 1), indicator lamps 1.5. Indicator lamps are off in both frames; their lit look is a design
choice. [I]

## Reference cameras (pixels, image 2000 x 1054, principal point at the centre)

    frame 1: f = 3693 (weakly determined), centre (41.0, 182.7, -213.4) P
    frame 2: f = 1739,                      centre (101.0, 34.9, -80.1) P

Rotation vectors and translations are in `ref/work/cameras.json` (local).

## Product view

Fixed front view, centred on (32.95, 14.65), plate 120 x 75 P, perspective camera 200 P in front.
Safe area = board bounding box plus 3 P.
