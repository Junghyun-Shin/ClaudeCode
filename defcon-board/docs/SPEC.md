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
  italic slant in the frames is perspective. The label lettering is not quite upright on its plates: rectified
  onto the sheet, its upright strokes lean by 0.11, 0.06, 0.02, 0.05 of a unit over the cap height in frame 1
  and by 0.06, 0.05, 0.03, 0.08 in frame 2 (DAYS, HOURS, MINUTES, SECONDS; the feet lie further left), while
  the upright edges of the plates beside them stand within 0.03. The model leans them by 0.10, 0.055, 0.025,
  0.08; read like the film, renders of both frames have 0.09, 0.05, 0.03, 0.07. [M]
- Each digit is 4 x 7 LED positions, 20 LEDs, 7-segment arrangement; corner and junction LEDs light when any
  adjacent segment is lit ("0" = 18 dots, "1" = 7, "2" = 16, "3" = 16, "4" = 13). [M]
- Digit spacing inside a window 6.09 P, window to window 18.85 P (regular model); individual digit origins
  deviate by up to 0.3 P: 0, 5.985, 18.541, 24.719, 37.711, 43.924, 56.741, 62.828. [M]
- The front faces of the countdown unit, the sign and the number panels lie within about 1 P of one plane;
  the wall sheet is about 5 P behind it (two-view parallax). [M]
- Positions far from the LED rows (sign, number panels, wall) carry 1 to 3 % uncertainty: the two frames
  disagree by that much when extrapolated, because the LED dots alone leave the focal length of frame 1 nearly
  free (see Reference cameras). Frame 1 values are used; they make the number panels square. [M/I]
- Absolute scale is not recoverable. P = 20 mm is assumed (unit 1.51 m wide). Cosmetic only. [I]

## Countdown unit

| Item | Value (P) | Mark |
|---|---|---|
| Outer front | X -4.75 .. 70.65, Y -8.05 .. 10.4 (75.4 x 18.45), read on the face plane (next row); this is the box of the model. Read in the LED plane it is Y -8.2 .. 10.0 | M |
| Heights on the face | everything on the face (labels, windows, lamps, strips) is read from both frames rectified onto the face plane Z = -0.42, where the two frames agree within 0.1. Rectified in the LED plane, frame 1 puts it all 0.37 too high (frame 1 shifts by 0.88 per P of depth, frame 2 by 0.49) | M |
| Module cells | 4 cells of 18.85; rails centred at X 13.97, 32.94, 51.88, 0.7 wide, Y -7.35 .. 9.7. Bare metal from the top down to Y 5.0, 5.7 and 4.4 (the three rails in frame 1; ends ragged by 0.5), painted below: both frames read 0.05 .. 0.08 at Y -1.5 .. 3.5 and 0.012 .. 0.025 near the top. Frame 1 down a rail, mean of the three by units of height: 0.026, 0.027, 0.033, 0.031, 0.043, 0.050, 0.056 from Y -7 to -1 and 0.055 .. 0.070 from Y 0 to 4. The tone of the metal is that profile over what the metal gives under the light of the scene (1.18 at Y -7, 0.93 at -4.3, 1.11 at -2.6, 1.15 at -1, 1.03 from 0.6, 0.88 at 5.5; one curve for the three rails), times a tone for the upper and for the lower part of each rail (`RAIL_TONE`: 0.97 and 0.98, 1.45 and 0.875, 1.45 and 1.02; the parts meet between Y -3.6 and -1.6). The three read alike in frame 1 (0.064, 0.062, 0.065 on average from Y 0 to 4; 0.034, 0.036, 0.034 from Y -7 to -3). Wear: read along a rail, the frame's band is uneven by 2.3 .. 3.7 % of its level between quarter and half units, by 3.9 .. 6.5 % between half units and units and by 5.7 .. 7.3 % between one unit and two (frame 1; rms of the differences between running means of the logarithm of the level over a quarter, a half, one and two units; frame 2: 3.4 .. 4.4, 3.9 .. 6.1 and 4.3 .. 6.7 %), so its marks are mostly large. Both frames have the rails dirty and scratched from the top down to Y -3 (uneven by 8 .. 15 % in windows of 2 units; the second rail to Y -5, the third to -2) and clean below (2 .. 6 %), and both have paint left along one side of two of them: the bare metal of the second rail is only 0.39 .. 0.45 wide from Y -5.5 to -2.5 (its left 0.3 painted), that of the third 0.34 .. 0.41 wide from Y -6.5 to -3.5 (its right quarter painted), against 0.59 .. 0.70 elsewhere. Model: soft blotches of about a unit under a speckle, and in the dirty part grime, stronger blotches and thin remains of paint that run along the rail (`RAIL_DIRT`, `RAIL_DIRTY`, `BARE_BLOT`, `BARE_STREAK`; the sizes of the remains are by eye), with the paint left on one side as measured (`RAIL_SIDE_PAINT`). It gives 3.4 / 4.8 / 6.8 %, 2.4 / 3.7 / 5.2 % and 3.3 / 6.0 / 8.2 % at the three scales on the three rails in frame 1 (frame 2: 3.7 / 5.1 / 6.7, 2.8 / 3.8 / 5.2 and 3.8 / 6.3 / 8.2 against the frame's 3.4 / 4.9 / 6.3, 3.6 / 3.9 / 4.3 and 4.4 / 6.1 / 6.7), against the frame's 3.7 / 5.4 / 6.6, 2.3 / 3.9 / 5.7 and 3.5 / 6.5 / 7.3 (an even mottle gave 2.4 / 2.6 / 3.1, 2.4 / 2.7 / 3.2 and 2.7 / 3.5 / 2.3), and bare widths of 0.38 .. 0.42 and 0.40 .. 0.45 where the paint is left on. What is left of the paint darkens the upper part of the second and third rail (0.67 and 0.75 of the frame with the tone of the lower part), so their metal is lighter there by that much [I]. Render / frame in frame 1 by units of height from Y -7 to 5: 0.71 .. 1.18 on the first rail (1.62 at Y -6, where the frame has a dark patch), 0.82 .. 1.24 on the second, 0.68 .. 1.22 on the third; means over Y -7 .. -3 and over Y -2 .. 5: 1.05 and 1.00, 1.00 and 1.01, 1.05 and 1.01; level of the whole band 1.01, 1.00 and 1.00 of the frame's. The frame's rails turn from blue-grey at the top (R/G 0.72 .. 0.80, B/G 1.05 .. 1.24 at Y -7 .. -4) to warm (0.88 .. 0.97, 0.79 .. 0.92 at Y 3 .. 5), and the model's turn with them: R/G 0.78 .. 0.83, B/G 1.09 .. 1.16 at Y -7 .. -4 and 0.94 .. 0.97, 0.93 .. 0.97 at Y 3 .. 5 (full render of frame 1, 1 January 2027, 96 samples; the three rails in boxes 0.4 wide), because the key falls off above the windows (see the run of the key): it is 0.54 .. 0.61 of the light on a rail at the top and 0.77 .. 0.82 at Y 3 .. 5. With the key level above the windows the model's rails stayed at R/G 0.90 .. 0.98, B/G 0.91 .. 1.00 all the way. At their lower ends the model's rails are a little less warm than the frame's | M |
| Front face plane | Z = -0.5 (rails, strips); face paint Z = -0.42, bluish slate: beside the windows frame 1 reads sRGB (32 .. 33, 37 .. 39, 40 .. 42), linear R/G 0.74 .. 0.83 and B/G 1.17 .. 1.20, and B/G 1.34 times that of the bare strip next to it (model: paint 0.0427, 0.0510, 0.0637 linear, which renders R/G 0.83 .. 0.84, B/G 1.20 .. 1.21 there). Below the windows frame 1 reads neutral (39 .. 47, 36 .. 46, 36 .. 45; R/G 0.95 .. 1.19), on the face sheet and on the access panels alike; the bare strips turn from cool to warm down the unit in the same way, so this is taken to be the light and the face has one paint. The access panels have their own (see HOURS / MINUTES lower panel) | M (one paint of the face: I) |
| Top strip | Y -8.05 .. -7.35 on the face plane, over the whole width, in front of the rails. The dark paint of the band below it (0.005 .. 0.007 where it is left) is worn off the strip: both frames show it bare over its whole height from the left end to X 21 and from X 32 to 52 (a band of light 0.56 .. 0.70 high between its half-height points, by cells of 2 along X), and bare along the lower edge only from X 22 to 32 (0.22 .. 0.35 high) and from X 52 to 64 (0.33 .. 0.45 high, a ramp from the paint down to the edge); the line goes on 0.2 high to X 66 and ends there (peak 0.012). Peak of the band in frame 1: 0.009 and 0.011 at the left end, 0.019 .. 0.023 from X 6 to 18 (0.030 in one spot at X 15), 0.012 .. 0.015 at X 18 .. 22, 0.011 .. 0.022 along the line over HOURS, 0.018 .. 0.026 from X 32 to 42, 0.014 .. 0.017 at X 44 .. 48, 0.022 .. 0.025 from X 48 to 62; the band is a fifth darker at its upper edge than at the lower one. Frame 2 has the same heights and the same dim left end. Model: the paint line and the tone of the metal along X and across the strip follow these values (`TOP_STRIP_PAINT`, `TOP_STRIP_TONE`, `TOP_STRIP_RISE`); its wear is that of the rails, dirty where the frame's band is uneven (by 6 .. 12 % in windows of 2 units at X 0 .. 3, 19 .. 21, 37 .. 38 and 48 .. 51 in frame 1, by 3 .. 6 % at X 5 .. 13 and 39 .. 47; `TOP_DIRT`), and gives 2.7 / 4.1 / 6.4 % left of X 21 and 2.9 / 5.4 / 7.4 % from X 32.5 to 51.5 at the three scales of the rails, against the frame's 3.7 / 5.7 / 8.4 and 4.5 / 7.5 / 7.1 (an even mottle: 2.6 / 3.4 / 3.6 and 3.3 / 4.4 / 3.6; frame 2: 2.4 / 4.6 / 6.2 and 3.1 / 5.6 / 7.3 against the frame's 2.9 / 5.0 / 6.5 and 3.2 / 5.8 / 5.0); the tone over SECONDS (1.03 .. 1.50, mean 1.26, at X 54 .. 64 against 0.68 .. 1.37, mean 0.92, at X 36 .. 50 over MINUTES; `TOP_STRIP_TONE`, one knot for each cell of 2) makes up for the key of frame 1, which gives the strip less there than the frame shows: frame 2, under its own light, has the band over SECONDS no brighter than over MINUTES, and the model reads 1.8 .. 2.0 of frame 2 there against 0.9 .. 1.4 on the rest of the strip. The tone has one knot for each cell of 2 along X, the mean of the frame's band (its centre +-0.15) over what the render gave in that cell; a curve with a knot every 2 to 10 units had left the model at 0.75 .. 0.87 of the frame from X 58 to 64 and at 0.65 .. 0.73 on the line at X 26 .. 28. Each picture read where its own band lies, the model gives in frame 1 heights within 0.07 of the frame's and, by cells of 2, a band mean 0.90 .. 1.13 of the frame's and a peak 0.92 .. 1.09 (sRGB level), but for the cell at X 2, where the frame's band is as dark as paint (0.007 .. 0.008; model 1.22, as before), the cell at X 52, where the paint begins (1.17, peak 1.02), the cells at X 32 and 34, which hold the upper end of a rail that the frame has 0.13 further right (1.60 and 0.86), and the end of the line at X 66 (1.40 on a level of 0.007). Before the tone by cells the same cells read 0.65 .. 1.22 (1.44 at X 32). In frame 2 the model's band reads 0.5 .. 0.7 of the frame's left of X 3, 0.9 .. 1.6 from X 4 to 52 and 1.8 .. 2.0 over SECONDS, as before. Frame 1 has the strip 0.13 .. 0.20 lower than its camera puts the model's (lower edge at Y -7.12 .. -7.26 against -7.38; the letters of the labels agree within 0.02 .. 0.04 at their lower edges and 0.07 .. 0.11 at their upper ones), frame 2 0.0 .. 0.2 lower, so the patch `unit top strip` (Y -7.95 .. -7.45, on the model's strip) holds the upper two thirds of the frame's band and the dark above it and reads 1.12 (full render of frame 1, 1 January 2027, 96 samples), where boxes 0.16 lower read 0.87, 0.90 and 1.01 (X 6 .. 18, 34 .. 42, 48 .. 62). The frame's band is blue-grey (R/G 0.74 .. 0.77, B/G 1.20 .. 1.27 on those three stretches), and so is the model's (R/G 0.69 .. 0.73, B/G 1.21 .. 1.25): the key has fallen to 0.18 of its lamp up there (see the run of the key), so 0.38 .. 0.46 of the light on the strip is the warm key and the rest the blue of the room. With the key level above the windows the same metal read grey-tan (R/G 0.88 .. 0.95, B/G 0.96 .. 1.03) | M (same paint as the band: I) |
| Band above the labels | Y -7.35 .. -6.03, a darker paint, blue-black: sRGB (13 .. 14, 18 .. 20, 23 .. 25) and 0.005 .. 0.007 in frame 1, 0.004 .. 0.006 in frame 2, 0.35 to 0.45 of the face below. The model's paint is a dark grey with little blue in it (0.0255, 0.0300, 0.0335 linear; 0.6 of that on the painted part of the top strip) and renders (13, 17, 21) in frame 1, 0.79 of the frame's level in the patch `unit band above labels` (full render of 1 January 2027): up there two thirds of the light is the blue of the room, and three tenths of what the paint gives back is its sheen in the colour of that light, so the blue of the band is the light's (solved from two renders with different paints; before the run of the key was continued to the top of the unit the paint was 0.0073, 0.0148, 0.0215). The bare strips next to the band are bluish in frame 1 as well (R/G 0.78, B/G 1.10 at Y -6 .. -2 against 0.90, 0.88 at Y -1 .. 4). Its height is the same in both frames and the strip above it does not shift against it, so it lies on the face: neither a shadow nor the underside of a hood | M (that it is paint: I) |
| End strips | 0.5 wide (model 0.6), each one sheet with worn paint, from the top strip down to the lower edge of the unit: the lip ends at their inner edges (frame 1 has both strips at 0.10 down to the corner). Right: dark paint above, bare below. The paint ends in a taper that both frames show alike (cross profiles of the strip by half units of height): the bare metal begins as a faint tip in the middle of the strip at Y -3.5, is 0.2 wide at -3 and reaches the inner edge at -2.6; along the outer edge the paint stays on, 0.2 wide at Y -2.5 and 0.1 at -2, down to -1.6 (model: end of the paint at Y -2.5 on the inner edge, -3.2 in the middle, -1.6 on the outer edge). The bare metal has two tones in both frames: frame 1 0.027 .. 0.037 from Y -2 to 2 and 0.086 .. 0.100 from Y 4 down to the corner, frame 2 0.036 .. 0.069 and 0.097 .. 0.122. The model's tone is frame 1 over what the metal gives under the light of the scene (0.97 down to Y 2, 1.82 at 3.6, 1.45 at 6.5, 1.22 at 9, 1.62 at the lower edge, where the key falls off): render / frame 0.94 .. 1.11 by units of height from Y -3 to the corner, each strip read on its own plateau. Frame 1 has this strip 0.2 left of where its camera puts the model's (plateau X 69.95 .. 70.35 against 70.15 .. 70.55), so the patch `trim right`, which lies on the model's strip, holds the edge of the strip and the dark wall beside it in the frame and reads 1.32 (patch table) while the strip itself agrees. Left: bare and dull above Y -3.2, where it ends in a ragged point (frame 1 0.012 .. 0.013 and 0.020 at the point; model 0.96 and 1.05 of it on the plateau of the strip above and below Y -5, 0.84 .. 1.12 by half units); painted from there to Y 6.9, darker and less blue than the other strips (frame 1 0.0084 .. 0.0098 at B/G 1.11 .. 1.21 from Y 2 to 6, at the black floor above that; model paint 0.0321, 0.0384, 0.0442 linear, render / frame 0.89 .. 1.05 from Y 2 to 6); bare and pale below (frame 1 0.034 at Y 7, 0.062 at 8, 0.100 at 9 and 0.096 in the corner; model 0.94, 1.03, 0.98 and 0.98 of it, 0.99 on the plateau of the strip). Only frame 1 has the lower end of the left strip this pale (frame 2: 0.010 .. 0.013 against 0.05 .. 0.07 on the right strip at the same height), so it may be the gloss of the metal rather than its tone; the model has the tone. Both strips are the same metal (0.190, 0.190, 0.182 linear): at their lower ends frame 1 has R/G 0.99 .. 1.07 and B/G 0.77 .. 0.85 on the left, R/G 0.89 .. 1.0 and B/G 0.83 .. 0.99 on the right (model 0.93 .. 0.98 and 0.88 .. 0.89 on the left, 0.91 .. 0.96 and 0.84 .. 0.93 on the right). The tones of the left strip are set under the key as it is at that end of the unit (0.53 of the lamp at X -3.6) | M (tone of the left lower end: I) |
| Label plate (black) | 17.1 x 4.3, centred in the cell, Y -6.03 .. -1.73; a black sheet (0.003 .. 0.004 in frame 1) whose letters are translucent | M |
| Label text | DAYS, HOURS, MINUTES, SECONDS; cap height 3.3 (letters with flat tops and feet are 3.26 .. 3.29 high in both frames); cap top 0.52 / 0.45 / 0.20 / 0.49 below the top edge of the plate (frame 1: 0.50, 0.51, 0.29, 0.50; frame 2: 0.57, 0.39, 0.15, 0.51); SECONDS falls to the right with its plate by 0.012 per unit (0.009, 0.015); the strokes lean (see the list above the table). Every letter was read on its own in both frames, at half the letters' own brightness at that place: left and right edge, width of the upright strokes, thickness of the bars (`LABEL_LETTERS`, 23 letters, each number the mean of the frames). The frames agree within 0.014 on the strokes, 0.025 on the bars and 0.03 on the widths of the letters; on where a word lies they differ by up to 0.13 along X (DAYS; its D by 0.20) and 0.12 along Y (HOURS, MINUTES), which the camera fits leave open, and the model takes the middle. Ink from -4.40 to 4.15 (DAYS), -5.03 to 5.33 (HOURS), -8.19 to 8.11 (MINUTES) and -8.10 to 7.89 (SECONDS) from the middle of the plate (outermost ink; SECONDS is 15.97 and 15.99 long in the two frames, not 15.8: its first S begins 0.12 further left than one level for the whole word reads it, the end letters being dim); strokes 0.45 .. 0.50 in DAYS and HOURS and 0.51 .. 0.59 in MINUTES and SECONDS, bars 0.47 .. 0.61; C as wide as O (1.91, 1.90), E and T wider and O, U, R, A narrower than an evenly set word has them. Condensed squared sans. Closest open font: Saira Condensed SemiBold (Medium where it needs less correction: E and C of SECONDS). Every glyph is stretched to its own width and its ink grown or shrunk along X and along Y until strokes and bars read like the film's at the film's sharpness (0.05). Letters are drawn 0.015 inside the edges of the table (the film's edges are rough, and along a straight side their middle lies 0.012 .. 0.018 inside the outermost ink); the A and the Y, which are widest at corners that a render rounds off, 0.03 outside them (set like the others they read 0.06 .. 0.11 narrower than the film's). The ink of a word grows by 0.005 / 0.005 / 0.003 / 0.007 on every side of a stroke (a rendered stroke reads 0.002 .. 0.006 thinner than its mask; the frames disagree by 0.004 .. 0.009). The M is drawn, not the font's: its V leaves the stems at their inner top corners, meets 0.43 of the cap height below the cap line and ends in a point at 0.751 (where its strokes have merged the V is 1.08 wide at 0.42 and 0.27 wide at 0.66 of the height in both frames; renders 1.09 and 0.27 .. 0.28); left stem 0.516, right 0.553 and 0.554 (renders 0.515 .. 0.518 and 0.555 .. 0.559). The Y has arms 0.53 and a stem 0.51 wide. Read with the same code in film and render (crop renders of 1 January 2027, 64 samples), film / render: median stroke 0.45 / 0.45, 0.475 / 0.475, 0.55 / 0.55, 0.50 / 0.525 in frame 1 and 0.45 / 0.45, 0.475 / 0.475, 0.575 / 0.5625, 0.525 / 0.525 in frame 2 (was 0.45 / 0.42, 0.47 / 0.40, 0.55 .. 0.57 / 0.47, 0.50 .. 0.53 / 0.45). That reading moves in steps of 0.025, and MINUTES and SECONDS sit on a step: of the runs of MINUTES 52.8 % (film) and 51.2 % (render) are 0.55 or shorter in frame 1 and 39.9 % and 50.0 % in frame 2 (the same masks rendered with 48 samples read 57.4 % in frame 1, and with 96 samples 54.8 % in frame 2, where the median is then 0.55 and film / render 1.045: on that step the reading of frame 2 falls either way with the noise of a render, and with more growth that of frame 1 does), of the runs of SECONDS 50.1 % and 29.7 % are 0.50 or shorter in frame 1 (the film reads both words one step wider in frame 2 than in frame 1, a render reads the frames nearly alike; SECONDS is fitted to frame 2, which shows it larger). Mean run, film / render: 0.470 / 0.475, 0.545 / 0.547, 0.513 / 0.525 (HOURS, MINUTES, SECONDS) in frame 1 and 0.466 / 0.469, 0.552 / 0.548, 0.526 / 0.529 in frame 2. Share of letter along the rows, film / render: 1.07, 1.02, 0.99, 1.01 in frame 1 and 1.07, 1.02, 0.99, 1.03 in frame 2 (was 1.07 .. 1.12, 1.19, 1.11, 1.17 .. 1.18); in DAYS the ink inside the word is 3.53 / 3.57 and 3.44 / 3.51 units per row, and the rest is light the film has at the ends of the strip and right of the S. Ink area of the letters, render / film: 1.01, 0.97, 1.01, 0.96 and 1.02, 0.96, 0.99, 0.97 (was 0.97, 0.84, 0.92, 0.85 and 0.98, 0.84, 0.91, 0.86); C of SECONDS 0.84 (was 0.64). Bars, render - film: -0.007, 0.000, -0.011, -0.002 and -0.003, -0.002, -0.009, +0.006. Edges of the letters against the film in each frame: within 0.05 for HOURS, MINUTES and SECONDS and 0.10 for DAYS (its D; was 0.15 .. 0.48), once the render is moved by half a pixel; as those pictures lay, 0.05 .. 0.10 in frame 1 and 0.07 .. 0.18 in frame 2 (the crop renders of that day lay half a pixel up and to the left of the fitted cameras, 0.04 .. 0.07 along X and 0.03 along Y at the labels; `add_camera` has used the fitted centre since, see Reference cameras). Still the font's and not the film's: the C has no ends turned in (film: they reach 0.33 and 0.67 of the cap height), the middle arm of the E is 0.30 longer (film: it ends at 0.75 of the width), the crossbar of the A lies lower (0.61 .. 0.78 of the height against 0.53 .. 0.695) and the A is solid from the top down to less than 0.25 of its height (film: 0.33) and 0.67 wide at its top (film: 0.41), the arms of the Y meet 0.2 lower, the crossbar of the H lies 0.08 lower (0.41 .. 0.58 of the height against 0.38 .. 0.56; 0.57 thick in both), the spine of the S slants (film: level, across the whole width), the right stroke of the R is 0.04 heavier and the left 0.01 lighter, and the bar that closes its bowl begins at 0.48 of the height and is 0.52 thick (film: 0.42 and 0.64); the outer corners of S, O, C, D and U are rounder, so that in the top and in the bottom tenth of their height these letters have 0.1 .. 0.35 less ink along X than the film's (a U is 0.13 narrower at half a unit above its foot). With that the ink of a letter is 0.88 .. 0.95 of the film's for the five S, 0.95 .. 0.97 for the two O, 1.09 .. 1.10 for the A and the Y, 1.04 .. 1.06 for the two E and 0.96 .. 1.05 for the others. Not lettering: along an upright stroke the film's letters brighten from 0.67 of their brightest at the top to 1.00 at nine tenths of the height and 0.91 at the foot, alike in both frames and in all four words (19 strokes); that is where the lamp lies behind the sheet (see Label light) | M (font: I) |
| Label light | the letters are lit from behind: brightest in the middle of each plate, falling to 0.35 .. 0.5 at the ends of the long words (frame 1 along MINUTES, eleven steps: 0.097 0.156 0.195 0.243 0.271 0.284 0.274 0.247 0.220 0.173 0.140), cream white (R/G 0.90 .. 1.08, B/G 0.63 .. 0.88); the mean over the ink of the letters of the four labels is 0.208, 0.215, 0.198 and 0.177 in frame 1 and 0.169, 0.174, 0.158, 0.140 in frame 2, which shows the same shape at 0.79 .. 0.81 of the level. The four lamps are set against each other with `LABEL_GAIN` 0.86, 0.98, 1.015, 0.93: the model reads 1.01, 1.01, 1.01 and 1.02 of frame 1 by that mean (crop renders of 1 January 2027, 64 samples; 1.24 .. 1.30 of frame 2). The frame's DAYS is uneven from letter to letter (0.221, 0.166, 0.212, 0.251, 0.194, 0.205 along its bar), so the brightest tenth of its bar, which the patch of the table takes, reads lower than its mean does. Model: one tubular lamp 10 long in a white box behind each sheet, as deep as the housing allows (emitter `label`), its axis 0.8 below the middle of the label. Along an upright stroke the film's letters brighten from 0.67 of their brightest at the top to 1.00 at nine tenths of the height and 0.91 at the foot (19 strokes; top third over bottom third 0.77 in both frames). A lamp at mid height lights a stroke evenly (0.79 at the top, 0.80 at the foot; 0.97), one that lies 1.2 lower gives 0.59 and 0.87 (0.70), this one 0.63 and 0.85 (0.76 in both frames). By thirds of their height the letters of the four labels then read 0.96 .. 1.06 of frame 1; with the lamp at mid height the top third read 1.08 .. 1.18 and the bottom third 0.88 .. 0.95. The numbers along the bars that follow were read with the lamps at mid height. The HOURS lamp ends 1 short on the right: in frame 1 its bar reads 0.193 and 0.146 at 3.5 and 4.9 right of the middle against 0.212 and 0.181 on the left (model 0.211, 0.137 and 0.227, 0.175). The MINUTES lamp reaches 1 further on the right: its bar reads 0.220, 0.168, 0.140 at 4.0, 5.4 and 6.8 right of the middle (model 0.241 .. 0.244, 0.151 .. 0.154, 0.137 .. 0.139; 0.205, 0.118, 0.103 with a centred lamp). The letters of DAYS, HOURS and SECONDS pass a warmer light than those of MINUTES (frame 1, middle of the bars: R/G 1.17, 1.10, 1.09 against 1.05, B/G 0.59, 0.61, 0.59 against 0.66), so every sheet has its own tint (`LABEL_TINT`; model R/G 1.15, 1.09, 1.08 and 1.04) | M (lamp, box and tint as the cause: I) |
| Window (smoked glass) | 13.7 x 8.3, centred in the cell, Y -1.03 .. 7.27; the paint of the face runs to the opening, there is no frame around it | M |
| Digit module behind the glass | a light grey satin face 4.34 x 7.0 behind each digit (X -0.67 .. 3.67 from its first LED column, Y -0.5 .. 6.5), 0.31 behind the LED tips: each digit sits on a lighter tile (frame 1: 0.013 against 0.005 .. 0.007 around it) with a dark gap between the two tiles. Frame 1 puts the edges of the tiles 0.3 higher; the model keeps them centred on the digit | M (depth and height: I) |
| LED | round domed red diffused, diameter about 0.62 P, orange-red core. An unlit one is level with the tile around it and has its colour, so the grid of unlit LEDs does not show in the frames: far from lit LEDs the dome reads 1.02 of the tile in frame 1 and 1.05 in frame 2 (red 1.04 and 1.02 of the tile's). Model: a pale resin dome, linear (0.82, 0.79, 0.80), soft sheen; it reads 0.95 .. 0.98 of the tile in frame 1, 0.96 in frame 2 and 1.10 in the front view (the dome shades itself when seen from the side) | M |
| Indicator lamps | DAYS: red, green, blue at X 0.25, 4.5, 9.0; SECONDS: one amber-brown at X 60.95; all at Y 8.63; all unlit in both frames. Each is a dark glass that is smaller than its opening, in a black ring. Opening: a dark disc, outer diameter 1.65 .. 1.7 (21 to 22 pixels in frame 1). Its edge, seen from the middle between the lamp's two screws, is a circle of radius 0.90, 0.86, 0.85 (red, green, blue) in frame 1 and 0.86, 0.88, 0.88 in frame 2, by a measure that gives 0.86 for a disc of 0.84. A second measure of the same kind (second round; it gives 0.89 for a disc of 0.86 and 0.82 for one of 0.80) reads 0.91, 0.88, 0.86 in frame 1 and 0.88, 0.89, 0.90 in frame 2, on SECONDS 0.84 and 0.78. It lies within 0.05 of that middle from left to right and 0.04 below it, except on the red lamp in frame 1 (0.09 left and 0.07 below); frame 2 sees the DAYS lamps 50 degrees from the right, so the edge stands no more than 0.05 off the face. SECONDS, which has no screws: 0.84 in frame 1 (0.14 right of the nominal centre), 0.79 in frame 2 (0.13 above it). Glass: in frame 2 a lighter disc 1.0 wide (0.95 .. 1.0 on SECONDS), centred, with a black crescent 0.3 wide beyond it. Frame 1, medians over rings about the nominal centre, rectified 0.13 in front of the face: 0.021, 0.023, 0.026, 0.024 within 0.25 (95th percentile 0.035, 0.051, 0.078, 0.052), 0.0062 .. 0.0081 from 0.25 to 0.5, 0.0055 .. 0.0064 from 0.5 to 0.7, 0.0069 .. 0.0106 from 0.7 to 0.85, 0.013 .. 0.021 from 0.85 to 1.0, face 0.018 .. 0.023. One glint each, above half its peak a bar wider than high (below that it has two arms, a hook: Known differences): above half its peak 0.28 .. 0.43 by 0.17 .. 0.35 in frame 1 (peaks 0.038, 0.063, 0.097, 0.066; 0.15 .. 0.22 above the line of the two screws), 0.23 .. 0.30 by 0.07 .. 0.12 in frame 2 (peaks 0.023, 0.051, 0.045, 0.027; at DAYS within 0.04 of the middle between the screws and 0.09 .. 0.12 above their line). It is pale in the colour of the glass: above half its peak R/G 1.59 on the red lamp, G/R 1.27 on the green, B/G 1.36 on the blue, R/G 1.49 on the SECONDS lamp in frame 1 (frame 2: 1.56, 1.10, 1.33, 1.83). The colour of the glass is dull and lies in and below the middle (frame 1): middle (0.030, 0.018, 0.015), (0.021, 0.028, 0.015), (0.031, 0.032, 0.048), (0.035, 0.022, 0.023); below the glint (0.014, 0.007, 0.006), (0.006, 0.010, 0.006), (0.008, 0.008, 0.017), (0.016, 0.009, 0.009); chroma (max - min) / max of the ring 0.25 to 0.5: 0.50, 0.38, 0.43, 0.35. Second round, each lamp about the middle between its own screws (SECONDS: the middle of its opening), on the plane of the face. The colour of the glass reaches to about 0.6: its saturation (max - min) / max, over rings of 0.05 about the middle of the coloured area, falls to half its value in the middle at 0.63, 0.53, 0.58 .. 0.68, 0.48 in frame 1 (0.70, 0.61, 0.69, 0.58 of the opening's radius) and at 0.48, 0.68 .. 0.73, 0.73 .. 0.78, 0.58 in frame 2 (0.55, 0.77, 0.88, 0.76). The coloured area lies 0.05 .. 0.20 below the middle of the opening in frame 1 and 0.11 .. 0.19 right of it in frame 2, towards the camera both times: the colour lies deeper than the ring. Frame 1, means over rings: 0.0185, 0.0210, 0.0261, 0.0208 within 0.25; 0.0081, 0.0117, 0.0118, 0.0089 to 0.5; 0.0052, 0.0058, 0.0062, 0.0063 to 0.7 (the black ring); 0.0078, 0.0082, 0.0099, 0.0100 to 0.85; 0.0120, 0.0151, 0.0186, 0.0204 to 1.0; face 0.0177 .. 0.0234. Medians within 0.25: 0.0186, 0.0190, 0.0195, 0.0146 (95th percentile 0.035, 0.047, 0.076, 0.051): 1.05, 0.97, 0.83, 0.65 of the face. Glass below the glint (median of its lower half): (0.0110, 0.0056, 0.0048), (0.0060, 0.0091, 0.0056), (0.0070, 0.0065, 0.0160), (0.0110, 0.0060, 0.0060); top of the opening 0.0056 .. 0.0064. Darkest twentieth of the lamp within 0.85, largest channel: 15, 14, 17, 17 sRGB (darkest hundredth 12, 12, 14, 15). Glint above half its peak: 0.46 by 0.37, 0.35 by 0.29, 0.35 by 0.27, 0.31 by 0.19, at 0.01, 0.07, 0.09 right and 0.09 left of the middle, 0.13 .. 0.21 above the screws' line; in frame 2 0.23 .. 0.31 by 0.08 .. 0.15 (peaks 0.024, 0.049, 0.046, 0.027), 0.00 .. 0.04 right of the middle at DAYS and 0.11 left at SECONDS, 0.06 .. 0.12 above the line. Model (second round): a flat black ring (albedo 0.023, matte without gloss, radius 0.86, 0.03 thick) round a well of radius 0.58 in the skin. The coloured body is the bottom of the well, 0.15 under the front of the ring: matte, one dark colour all over (albedo (0.045, 0.023, 0.022), (0.023, 0.033, 0.023), (0.024, 0.023, 0.050), (0.039, 0.022, 0.024)), its wall 3 times as light (depth and wall: I, from the place of the coloured area and the tone at the top of the opening). Over it a clear dome (foot radius 0.62, rise 0.28, top 0.31 above the face). The SECONDS lamp has 0.93 of these radii (ring 0.80): the dark opening, measured through its middle in the direction that a view does not foreshorten, has 0.96 of the mean of DAYS across in frame 1 (1.71 against 1.83, 1.77, 1.73; model 0.93) and 0.92 up and down in frame 2 (1.58 against 1.73, 1.73, 1.71; model 0.92). The dome mirrors the key on its crown only (gloss full to 22 degrees of tilt, none from 36) in two lobes, both wider than high: a streak (slope 0.24 sideways, 0.03 up and down; reflectance 0.0026, 0.0054, 0.0081, 0.0050) and a sheen round it (0.28 and 0.14; 4.6, 2.4, 1.8, 2.6 times the streak's reflectance); the two lobes are I, their strengths fitted to frame 1. The gloss mirrors nothing below the horizontal (full where the mirror direction of the view is level or points up, none from 12 degrees down; I): the fill of this scene glows from the lower room, and a glass that mirrored it had, from the front, a blue-grey veil on its lower half (the fill's share there 1.2 to 1.7 times that of frame 1), which no frame shows: in frame 2 the lower half of each glass mirrors the lower room to the left and is as saturated as in frame 1 ((max - min) / max of its mean colour 0.43, 0.41, 0.48, 0.60 against 0.55, 0.35, 0.51, 0.44). From the front the lower half of the glass has 0.54, 0.35, 0.54, 0.46 on the 2k plate (with the veil 0.42, 0.41, 0.62, 0.41, measured at 192 samples under the narrower glare of a piece of the picture, as the fill's share above). Model in frame 1 (its numbers and those of frame 2 are taken from renders at 768 samples of a piece of the frame with 40 pixels of margin round the lamps, under a glare of the width that the whole frame has; medians, shares of the face and glint sizes rest on 8-bit values and a grid of 1/48, so 0.02 in them is no difference), measured as the frame in the second round: edge of the disc 0.89 at DAYS and 0.82 at SECONDS; colour to 0.58, 0.58, 0.63, 0.53 (0.66, 0.66, 0.72, 0.65 of the opening's radius; in frame 2 0.53, 0.58, 0.63, 0.53 and 0.60, 0.66, 0.72, 0.66), the coloured area 0.11 .. 0.13 below the middle on three lamps and centred on the blue; means over rings relative to the frame: 0.87, 1.17, 1.11, 0.94 within 0.25; 0.96, 0.82, 0.82, 0.96 to 0.5; 1.06, 1.16, 1.10, 1.10 to 0.7; 0.81, 0.91, 0.81, 1.11 to 0.85; 1.31, 1.17, 1.05, 1.13 to 1.0 (the frame's edge is softer and its red disc larger); medians within 0.25: 0.0121, 0.0177, 0.0187, 0.0116 (95th percentile 0.034, 0.057, 0.074, 0.055): 0.64, 0.81, 0.81, 0.51 of the face, the frame's patch of light being broader and flatter than two lobes of gloss; glass below the glint (0.0110, 0.0056, 0.0052), (0.0065, 0.0097, 0.0060), (0.0075, 0.0070, 0.0152), (0.0123, 0.0070, 0.0070), and by the mean of the middle half of its values, which is finer than a median of 8-bit values, (0.0111, 0.0058, 0.0053), (0.0065, 0.0095, 0.0063), (0.0076, 0.0072, 0.0156), (0.0120, 0.0068, 0.0068) against the frame's (0.0109, 0.0054, 0.0049), (0.0060, 0.0090, 0.0059), (0.0070, 0.0068, 0.0154), (0.0114, 0.0062, 0.0064), by that mean 2 to 10 percent lighter in every channel (the bodies were fitted under the narrower glare of a piece of the frame, under which these renders lie within 0.0002 of the frame's); top of the opening 0.0051 .. 0.0059; darkest twentieth 16, 17, 20, 18 sRGB (hundredth 14, 15, 20, 15); glint 0.40 by 0.19, 0.35 by 0.19, 0.35 by 0.15, 0.31 by 0.17 with peaks 0.038, 0.064, 0.090, 0.061, within 0.02 of the middle at DAYS and 0.10 left at SECONDS, 0.14 .. 0.15 above the screws' line. Mean sRGB colour of the whole lamp (within 1.0) against the frame: distance 4.0, 3.5, 1.5, 3.1; of the zone 0.4 to 0.7: 2.4, 3.4, 1.5, 1.1. The face next to the lamps is bluer in the model than in the frame (0.85 to 1.0 at the blue lamp: (0.018, 0.020, 0.022) against (0.020, 0.018, 0.019)): on the red, the green and the SECONDS lamp the mean of the model is 3.1, 3.3 and 2.2 sRGB bluer than the frame's, most of it from the ring 0.85 to 1.0. Model in frame 2: edge 0.89 and 0.82; glint 0.33 .. 0.35 by 0.12 .. 0.19 with peaks 0.036, 0.064, 0.097, 0.069, 0.02 .. 0.07 left of the middle and 0.16 .. 0.19 above the screws' line. Frame 2 is darker than the model's key makes it (face 0.0055 .. 0.0063 at DAYS and 0.013 at SECONDS against 0.018 .. 0.023), and its DAYS lamps lie 0.17 .. 0.31 right of where the camera of that frame puts them, so each lamp is measured about the middle between its own screws there: the middle of the glass (median within 0.25) has 1.27, 1.18, 1.18 of the face at DAYS and 0.37 at SECONDS; the model has 0.48, 0.54, 0.53 and 0.47. Frame 1 decided the brightness of the glass. Lit look: a filament behind the glass, seen as a hot core in a glow that falls off to the rim, with a little of its light on the ring and on the face around it (relative to the lamp's strength: the filament 0.14 above the face, passed on by a point of the glass within 1 - cos = 0.30 of the line from it, brightness 3; the glow 0.06 at the rim and 0.45 more towards the middle; the flank of the glass passes 4.5 times the filament's light on towards the face, back at its own brightness 17 degrees above the face; front view on the 2k plate, the four lamps at strength 1.5, luminance of the picture without the glare of the display transform: the face 0.9 to 1.2 from the axis gains 1.40, 1.78, 0.35 and 2.95 of 1000 on 16.4 .. 23.8, that is 8.6, 9.5, 1.7 and 12.4 percent; the ring gains 11.3, 12.6, 1.9 and 4.7 on 6.7 .. 9.8; the blue lamp is a quarter as bright as the red, and the face next to it gains 1.3 of 1000 in the blue channel. With the glare, as the page shows it, the light of the bright glass lies on its surroundings as well: the face gains 2.30, 2.92, 0.57 and 4.32 of 1000, that is 14.1, 15.8, 2.8 and 18.2 percent, and the ring 12.9, 14.6, 2.2 and 7.5) | M (well, lobes of the gloss, lit look: I) |
| Screws | heads of diameter 0.18, only where the frames show them: rails and end strips at Y 1.0 and 7.17; under the windows at Y 7.12 (X 18.3, 21.6, 37.8, 41.1, 46.0); either side of each DAYS lamp at +-1.35; along the lip at X -3.8, 2.4, 8.4, 13.4, 21.6, 29.8, 37.9, 46.4, 49.4, 59.5, 69.7; on the face at (13.4, 7.17) and (54.7, 8.58) | M |
| Bottom lip | Y 9.7 .. 10.4, one sheet between the two end strips (X -4.15 .. 70.05). Worn bare metal under DAYS, from its left end to X 14 (dull: frame 1 0.04 .. 0.065), and under SECONDS, from X 53.8 to its right end (0.073 .. 0.096); painted between (0.013 .. 0.027); the two ends of the paint are ragged. The bare metal is dirty in places: olive blotches and dark chips, more uneven under DAYS (from one quarter unit to the next 17 % of the mean in frame 1, 12 % under SECONDS). Both frames have the same stretches dirty and clean (uneven in windows of 2 units by 7 .. 11 % from the paint's end to X 59 under SECONDS, by 2 .. 3.5 % from X 60 to 65 and beyond 68; under DAYS by 9 .. 13 % at X 8 .. 12.5 and around X 1.5, by 4.5 .. 6.5 % between), and the paint of the face wavers over the upper edge of the band: the bare band is 0.60 high under DAYS, its edge uneven by 0.10 (rms by units along it, frame 1) and 0.25 .. 0.3 lower at X -0.5 .. 0.5, and 0.63 high under SECONDS, uneven by 0.045. Model: soft blotches under a fine speckle, grime and chips where the frames have them (`LIP_DIRT`, `BARE_CHIP`; the size of the chips is by eye) and the edge of the paint as measured (`LIP_EDGE_PAINT`). At the three scales of the rails it gives 2.7 / 4.4 / 6.0 % under SECONDS and 3.5 / 5.7 / 5.0 % under DAYS in frame 1, against the frame's 3.2 / 3.6 / 4.8 and 4.8 / 5.6 / 5.3 (the even speckle gave 3.5 / 4.1 / 4.5 and 4.1 / 5.7 / 6.3), and in frame 2 2.9 / 4.8 / 6.6 and 4.1 / 6.3 / 4.4 against the frame's 3.0 / 4.2 / 6.0 and 3.4 / 4.1 / 4.2 (the even speckle: 4.1 / 4.4 / 4.6 and 4.9 / 6.8 / 7.1), and a band 0.63 and 0.59 high with its edge uneven by 0.03 and 0.06. Level along the band: the frame's band is level within a seventh along each bare end but for the outer stations (sRGB level of the peak across the band by stations of 2 in frame 1: 79, 72, 68, 63, 72, 67, 63, 67, 69 under DAYS from X -4 to 12; 67, 82, 83, 88, 90, 85, 83, 81, 72 under SECONDS from X 54 to 70), while the key of the scene thins out towards both ends of the unit: with one tone for each end the model read 0.77 .. 0.88 of the frame at X -4 .. 0 and 1.07 .. 1.15 at X 6 .. 12, 1.03 .. 1.09 at X 54 .. 58 and 0.82 .. 0.88 at X 62 .. 68. The tone of the metal is therefore the level of the frame's band over what the metal gives under the light of the scene, station by station (`LIP_TONE`) [I: the light is left as it is]. The left end is the brightest part of the band under DAYS in both frames (frame 1 0.095 .. 0.101 from X -4.25 to -3.5 against 0.057 on average, frame 2 0.012 .. 0.015 against 0.009): there the metal is as pale as the lower tip of the end strip beside it (0.31 linear). Where the frames disagree the tone lies between them (frame 1 dips to 0.048 at X 8 and has 0.065 at X -2; frame 2 is level from X 4 to 12 and at its mean at X -2). Render / frame 1 at the nine stations of each end, sRGB level of the peak: 0.95 .. 1.04 under DAYS and 0.98 .. 1.04 under SECONDS (band mean 0.91 .. 1.11 and 0.96 .. 1.06; with one tone for each end 0.59 .. 1.32 and 0.69 .. 1.19); at stations one unit further right 0.92 .. 1.03 and 0.96 .. 1.06 (band mean 0.85 .. 1.04, the 0.85 at X -1, and 0.93 .. 1.10). In frame 2 the model's bare lip is brighter than the frame's all along, 1.5 .. 2.5 times under DAYS (3.4 at the left end) and 2.2 .. 2.9 times under SECONDS (4.0 at the right end) in the band mean, where it was 1.4 .. 2.6 and 1.8 .. 2.6 (2.9 and 3.8 at the ends): frame 2 has the bare lip at a sixth (DAYS) and under a half (SECONDS) of its level in frame 1, the model at a third and at 1.2 times [M]. Whether that is the light of frame 2 or a metal that gleams more narrowly than the model's is not resolved, and the finish is not refitted here [I]. Front view, same stations without the two that hold an end of the sheet or of the paint: the peak across the band is level within 0.90 .. 1.10 of its mean under DAYS and 0.92 .. 1.06 under SECONDS (sRGB level; the frame's own band in frame 1 0.93 .. 1.07 and 0.96 .. 1.07), the band mean within 0.84 .. 1.22 and 0.82 .. 1.14; with one tone for each end the peak ran from 0.81 to 1.21 and from 0.88 to 1.12. The pale left end stands out more from the front than in the frames: its first 0.6 units read 1.8 times the rest of the band under DAYS and the next 1.5 units 1.3 times (frame 1: 1.7 and 1.14; frame 2: 1.3 .. 1.7 and 1.0), because the pale metal keeps its level from the front where the dull metal loses its gleam | M (tone along the band: I) |
| HOURS / MINUTES lower panel | access panel Y 7.7 .. 9.7: a raised plate that stands on the lip and ends 0.25 from the rails (frame 1: X 14.65 .. 32.3 and 33.5 .. 51.4); maker's label on MINUTES at X 35.4 .. 39.0, Y 7.8 .. 9.0: a faint pale print, a small mark above two lines of text (wording and mark made generic). The plate stands 0.26 off the face. Its lower and right sides are in shade and show as dark lines whose weight goes with the obliquity of the view: along the lower edge the darkest point is 0.26 of the panel and the line weighs 0.25 P of black in frame 1, 0.51 and 0.14 in frame 2; along the right edge 0.09 P in frame 1 and 0.22 in frame 2; no line along the upper and left edges (model: lower edge 0.27 of the panel and 0.20 .. 0.21 P in frame 1, 0.28 .. 0.31 and 0.14 .. 0.15 P in frame 2; right edge 0.07 P in frame 1 and 0.22 .. 0.27 in frame 2). The paint of the plate is lighter and less blue than the face: frame 1 0.0248 and 0.0258, 1.18 times the face beside the windows, at R/G 0.91 and B/G 1.06 at the ends of the panels, away from the glow of the digits; in frame 2 the panels are 1.04 to 1.2 times lighter than the lower band of the cells without one (model paint 0.0477, 0.0527, 0.0620 linear: render / frame 1.00 .. 1.01 under HOURS and 0.95 .. 0.96 under MINUTES, R/G 0.89, B/G 1.07 .. 1.09; in the middle of the panels the frame is warmer, R/G 0.96 and 1.03, which is the red of the digits above and is not followed). In both frames the quarter unit of face between a rail and the left end of a panel is as dark as the painted rail (frame 1 0.019); in the model it is lit face (0.024) | M (wording: I) |
| Housing depth | about 3 | I |
| Tubes the unit hangs on | X 3.92 and 61.7, diameter 0.88; see Wall and mounting | M |

## DEFCON sign

| Item | Value (P) | Mark |
|---|---|---|
| Outer frame | X 16.6 .. 49.4, Y 13.15 .. 19.75; frame 0.45 thick, a brown paint under a glossy coat (linear Rec.709 0.0887, 0.0793, 0.0647; the coat as on the panel frames, see Number panels; no bare metal shows in the frames). Frame 2, towards whose camera no lamp is mirrored, shows the paint. Read where they lie, in windows 0.2 wide on their centre lines, its members are 0.026 .. 0.041 (top) and 0.016 .. 0.023 (bottom), both rising to the right, 0.014 .. 0.018 (left) and 0.026 .. 0.032 (right), display-linear, with R/G 1.03 .. 1.13 and B/G 0.84 .. 0.89 (medians of the members; single stations 1.0 .. 1.2 and 0.82 .. 0.95). The model has 0.026 .. 0.030 on all four (R/G 1.06, B/G 0.79): 0.77 of the film on the top member, 1.41 on the bottom one, 1.59 on the left one and 1.09 on the right one (with the satin paint before, 0.030, 0.027, 0.014: 0.60, 0.98, 0.91 and 0.96). In frame 1 the bottom member reads 0.105 .. 0.141 and the right one 0.032 at its upper end and 0.055 at its lower: the image of the long lamp in the coat (see Light, the long lamp), which the model carries member by member (0.99 .. 1.01 and 0.99 .. 1.03 of the film; before 0.49 and 1.05). The top member reads 0.031 .. 0.049 there, with the red of the face bleeding over it (R/G 1.3 .. 1.7) and highest at X 23 .. 33, where the image is brightest on the members below; the model gives it a faint image (0.90 .. 1.03; before 1.45). The left member, which the image does not reach, reads 0.020 .. 0.026 in frame 1 and 0.029 .. 0.032 in the model (1.24 .. 1.47; before 3.2). So the left member is darker than this paint in both frames and the bottom one in frame 2, and the top one is lighter in frame 2: no one paint gives the four, and the level lies between them | M (one paint for the four members, the image on the top member: I) |
| Face | painted red, lit from the front (see Light); cream white letters DEFCON, cap height 4.6, text X 19.2 .. 46.8; upright bold grotesque (FreeSans Bold as stand-in). The letter block lies 0.13 below the middle of the face (caps from 1.13 to 5.73 below the upper edge of the sign; in the middle before 1 January 2027). Measured over the stems of D, E, F and N between the members of the frame (edges of R - G fitted under a blur), the red above the letters is 0.70 high in frame 1 and 0.66 in frame 2 and the red below them 0.49 and 0.47. The model has 0.62 and 0.62 above and 0.33 and 0.40 below, and the middle of its letters lies within 0.02 of the film's in both frames (0.013 and 0.005 lower). Its letters are higher than the film's by this measure, 4.58 against 4.44 and 4.37, which takes the red below them; by the edges of G the heights agree within 0.3 % in frame 1 and differ by 3.8 % in frame 2, and the cap height is left as it is. The letters read sRGB (160, 148, 131) in frame 1, model (158, 148, 133) (means of six bands down the face) | M (font: I) |
| Red field | the red has paled towards orange, least at the two ends and most in a zone around the letters E, F and C: in frame 1 G/R (display-linear, zones of 2 P) is 0.13 left of X 19.5, 0.18 .. 0.29 from there to X 29.5, 0.34 and 0.31 at X 29.5 .. 33.5, 0.27 and 0.21 up to X 37.5 and 0.15 .. 0.20 right of that; frame 2 shows the same layout (0.19 at the left end, 0.34 and 0.33 in the zone, 0.18 .. 0.23 right of X 37.5). Where it has paled the red is also lighter: X 29 .. 35 reads sRGB (154, 89, 66) in frame 1, the whole field (149, 72, 55). In the two margins outside the lettering it is darker than its paling accounts for: R is 0.87 (left) and 0.83 (right) of the mean of the field in frame 1, 0.90 and 0.87 in frame 2. The model darkens the left margin by a tenth and the right one by a sixth; with the wash of the wall kept off the ends of the sign (see Light, the pool on the wall) it has 0.90 and 0.85 in frame 1 and 0.88 and 0.85 in frame 2, between the two frames. Over this the field varies in soft blotches of 1 .. 5 P: G/R by a sixth of itself (rms), R by 6 % in frame 1 and 4 % in frame 2, a paler blotch being a lighter one (correlation of R with G/R 0.6 in frame 1, 0.3 in frame 2); below 1 P the field varies by 3 % in R where the letters vary by 2 %, which is the grain of the film. The blotches are laid out after the maps of the two frames (one pattern of noise of 1.5 .. 11 P, chosen for its agreement with both), so they are the film's in layout and size, not blotch for blotch. Model in frame 1, with the image of the long lamp in the coat (1 January 2027, 64 samples; red pixels between Y 13.85 and 19.05, by which the film's field reads (149, 78, 61)): field sRGB (149, 78, 61), ends (140, 56, 43) and (135, 57, 44) against (140, 53, 41) and (135, 55, 43), X 29 .. 35 (156, 95, 73) against (153, 91, 69); R of the ends 0.87 and 0.81 of the field as in the film, in frame 2 0.87 and 0.84 against 0.88 and 0.83. G in cells of 2.4 P along the field is 0.86 .. 1.10 of the film's in frame 1, 0.99 over all, and 0.78 .. 1.27 in frame 2, 1.00 over all. Frame 1 alone has G/R rise from the upper to the lower quarter of the field (0.20, 0.23, 0.27, 0.31 by this measure) with R lowest in the upper quarter (0.91 of the mean); frame 2 has the height even (0.25, 0.29, 0.26, 0.26). So the rise is not in the paint: it is what the coat mirrors in frame 1 (see Gloss of the face), and the model has 0.20, 0.25, 0.27, 0.29 and 0.89 in frame 1 and 0.18, 0.20, 0.20, 0.18 in frame 2. Strength of the blotches on what both frames share (the grain of the film differs from frame to frame, the blotches of the sign do not: square root of the covariance of block means between the two rectified frames), film / model: R 0.97, 0.90 and 0.70 on blocks of 0.5, 1 and 1.5 P, G/R 1.25, 1.02 and 0.65. Frame by frame, which holds the grain, G/R is 1.1 to 1.6 times the model's at 0.5 and 1 P and R 0.8 to 1.2 times. In single red areas (rms of the luminance over blocks of 0.5 P) the film is 1.7 and 2.7 times the model in the left margin in the two frames, 1.0 and 1.4 in the right one and 1.6 to 2.75 in the counters of D and O: the model's unevenness grows with the paling from left to right, the film's is the same at both ends. That is a matter of layout, not of one amplitude, and the two maps are as they were | M (that it is the surface of the coat and not its thickness: I; lit from behind the model's sign is evenly red) |
| Dust on the face | both frames show the red washed out with neutral grey: sRGB (149, 78, 61) from 38 degrees below (frame 1, the whole field), (122, 64, 59) from 39 degrees to the right (frame 2; G/R 0.27, B/R 0.23 display-linear). The same pallor from two directions cannot be the gloss of the coat, which shows a lamp to the camera of frame 1 only: it is modelled as a thin matt layer of dust (optical thickness 0.07, grey 0.5) that pales the face from every side, a little more at a slant. The model reads (149, 78, 61) in frame 1 and (144, 65, 50) in frame 2 (G/R 0.19, B/R 0.11). Frame 2 has the whole face paler and darker than frame 1 has it, letters and red alike: its colours are those of the model mixed 28 % towards their own luminance, at 0.85 of the level (five bands of the red field and of the letters then agree within 13 % in every channel; frame 1 agrees within 6 % as it is). No red gives that in one frame and not in the other, so its level and tint in frame 2 are no target. As rendered the six bands of the red field read G 0.92 .. 1.26, R 1.39 .. 1.68 and B 0.65 .. 0.90 of frame 2; before the coat mirrored the long lamp 1.10 .. 1.37, 1.44 .. 1.72 and 0.77 .. 0.94, so green and red are nearer and blue is further off (mean distance over the eighteen values as before, 0.26 in the logarithm) | M (colours), I (dust; why frame 2 is paler) |
| Gloss of the face | in frame 1 the red field brightens from its upper to its lower edge: six bands read G 0.050, 0.072, 0.079, 0.089, 0.099 and 0.100 and R 0.258 .. 0.328 (display-linear), where the letters brighten by 7 % (G 0.283 .. 0.304) and frame 2 has the field level (G 0.050 .. 0.061 in its five upper bands). Inferred: the image of the long lamp (see Light) in the red coat. The model has it run along the face as on the bottom member of the frame and fade out towards the upper edge; the red coat mirrors 0.63 of what a clear coat does and the open sheet of the letters 0.19 (`SIGN_GLOSS`), in a narrow lobe (roughness 0.1, without the long tail of the usual one, which would bring in the key from ten degrees off). Model / frame 1 in the six bands: G 1.00, 0.98, 1.03, 0.98, 0.99, 0.98, R 0.97 .. 1.04, B 0.94 .. 1.04; letters G 0.99 .. 1.02. Before, a wide weak lobe (0.15 of a clear coat's reflection at roughness 0.5) brought the key into both frames, and the bands read G 1.27, 1.05, 1.00, 0.88, 0.79, 0.64 of frame 1. Frame 2 and the front view, which look 14 and 30 degrees past the lamp, get nothing from the narrow lobe; from the front the face reads 0.96 of what it did. With the narrow lobe the orange that the red pales towards has a sixth less green and blue (0.86, 0.285, 0.159) | M (levels), I (that it is the coat) |
| Frame below | open frame X 16.6 .. 49.4, Y 20.12 .. 24.3 in the plane and paint of the panel frames (Z 0.2 .. 0.6), members 0.35 (the lower one 0.40), post at X 32.65 .. 33.15; the two bays are dark: the wall shows through. It stands on the frames of the panels: frame 1 shows its lower member and their upper ones as one band 0.82 high with a faint line along it (a tenth darker), frame 2 the same. Between its upper member and the frame of the sign both frames show a dark band with nothing in it, 0.55 high from 37 degrees below and 0.45 where the camera is level (frame 2): a gap, 0.37 in the model. Its members are lighter than those of the panel frames in frame 2, where the coat mirrors no lamp: 0.018 on average (top member 0.014, left upright 0.013, post 0.019, right upright 0.0205, lower member 0.023) against 0.013 on the members of the frames of panels 4 to 2 under them, and 1.87 times the black faces under them; model 1.80 (see Light, `KEY_STAND`). In frame 1 they carry the image of the long lamp: 0.060 on the left upright, 0.096 on the right one, 0.12 on the post, 0.096 .. 0.146 along the top member and 0.106 .. 0.146 along the lower one; model 0.98 .. 1.03 of that at 26 stations | M (depth 0.4 and Z: I) |

## Number panels 5 4 3 2 1

Five square panels, left to right 5, 4, 3, 2, 1. Boxes from X -0.5, pitch 13.4, each 13.1 wide; Y 24.3 .. 37.4;
dark glossy frame 0.45 (0.40 to 0.51 in frame 1), standing out 0.06 over its box on the left and on the right; matte
black face; the numerals are flat pieces of a white translucent sheet (stroke about 1.45) set into the face flush,
smooth on the front, lit from behind when active, pale blue-grey when unlit. Lit in both frames: 3. [M]

Paint of the frames, of the joints between them and of the open frame under the sign: a dark, nearly neutral
paint (linear Rec.709 0.0498, 0.0471, 0.0446) under a smooth glossy coat (roughness 0.08, the gloss even: no
patches, no grain).

Frame 2 shows the paint alone: no lamp is mirrored towards its camera. There, in windows 0.2 wide on the centre
lines of the members, read where the members lie, a member is 1.47 (top members, 30 stations) and 1.34 (uprights,
45 stations) times the black face beside it at the same height, single stations 0.8 to 2.1, and a member of the
open frame 1.87 times the faces under it (26 stations, 1.1 to 2.5). The members lie at 0.007 to 0.020
(display-linear), at the black floor of that frame, whose faces are darker than the model's (0.006 to 0.010
against 0.011 to 0.012); the ratio keeps the contrast the eye sees. The model has 1.50 (1.42 .. 1.59), 1.51
(1.42 .. 1.57) and 1.80 (1.74 .. 1.88): every one of these stations is within 25 % of 1.6 or of the film's ratio
there. In level the model's members are 1.3 (top members) and 1.6 (uprights) times the film's, as its faces are
(1.2 to 1.9). Hue in frame 2: film R/G 0.93 .. 0.96 with B/G 1.0 (open frame 1.00 and 0.92), model 0.95 .. 0.96
and 0.92 .. 0.93 (1.01 and 0.88). The bottom members are not among these stations: the film's panels end 0.7
higher than the model's in frame 2 and the stations fall on the black under them (0.001 .. 0.004); where a bottom
member can be made out (panel 4, X 16 .. 18) it is a line of 0.009 under a face of 0.007.

Frame 1 looks up at the board from below and sees on this paint the mirror image of a long lamp in the coat (see
Light, the long lamp): the members read 0.02 to 0.17 there where the paint alone gives 0.016 to 0.021, and the
bright ones are warm (R/G 0.88 .. 0.96, B/G 0.62 .. 0.75). With the image carried member by member the model reads
0.98 to 1.03 of frame 1 at all 144 stations of the panel frames and the open frame (the bottom member of panel 3,
which its lit numeral lights, left out), with R/G 0.93 and B/G 0.69 .. 0.73 on the bright members (film 0.89 ..
0.90 and 0.68 .. 0.74; open frame 0.97 and 0.68). The dim members are greener in the film than in the model
(panel 5: R/G 0.75 .. 0.91 against 0.93 .. 0.95).

Seen from the front a member of a panel frame is 1.60 to 1.83 times the black face beside it and a member of the
open frame 2.1 to 2.2 times the faces under it (3.1 to 4.0 and 4.5 to 5.0 with the paint before).

Before 1 January 2027 the paint was a dark olive with a satin sheen (0.0526, 0.0702, 0.0407). Its sheen of the key
lamp was taken for two thirds of what frame 1 shows of a member; it was level along the row (0.06 to 0.11 on
every member where the frame has 0.035 to 0.155) and left the members 2.9 to 3.8 times the faces in frame 2.

Inferred: the coat and its roughness. The image of the lamp ends over 8 P along the top member of panel 4 (3.4
degrees of its direction), which a coat of roughness 0.15 would give if the lamp ended sharply; the coat is at
least that smooth, and 0.08 is a choice. Not modelled: in frame 2 the film's frames grow lighter to the right
(uprights 0.009 on panel 5, 0.014 on panel 2 and 0.016 on panel 1; uprights of the open frame 0.013, 0.019 and
0.0205; frame of the sign 0.016 on its left member and 0.028 on its right one, 0.026 to 0.041 along the top one)
where the model's are level; the black faces rise less and not steadily (0.0070, 0.0086, 0.0097, 0.0080 and
0.0080 from panel 5 to panel 1). That is a sheen, or the room mirrored in the coat, at the black floor of the
frame. [M; the coat, its roughness and one paint for all members: I]

| Item | Value (P) | Mark |
|---|---|---|
| Pieces of the numerals | flush with the face. Unlit, their upper edges are soft over 0.33 .. 0.49 in frame 1 and their upper and left edges over 0.35 .. 0.46 in frame 2, while the opposite edges are sharp (0.14 .. 0.27); the lit 3 is sharp all round (0.10 .. 0.16). In frame 2 the unlit strokes are 1.23 .. 1.31 wide at half level against 1.43 .. 1.51 in frame 1, but 1.46 .. 1.52 from the foot of the soft edge. That is the shading of a rim of about 0.2 under a broad lamp. The key lamp of the rig is compact and draws such a rim as a hard dark band on the upper edges (frame 1, front) and the left ones (frame 2), which no frame shows; so the pieces are flush and their soft edges are not reproduced | M (edges), I (flush) |
| Face | front 0.05 behind the front of the frame (the strokes lie 0.13 +/- 0.1 behind the frame fronts in frame 2) | M, weak |
| Face | matte black, no mirror image of any lamp in either frame; sRGB luminance 25 .. 33 in frame 1 | M |
| Joint between neighbours | the dark line between two frames is 0.16 .. 0.23 wide in frame 1 (between the half levels of the two edges, on a pitch that this frame shows 2 % too large) and 0.15 .. 0.19 in frame 2, the members beside it 0.44 .. 0.45; 0.18 in the model. It is closed 0.10 behind the frame fronts by a strip in the frame paint that has the wash and the light of the room (the key and the long lamp are shuttered to the frames): in frame 1 the joints read as dark as the faces (sRGB luminance 28 .. 34 beside 25 .. 33), with a yellow-olive tint, not black; in frame 2, where the camera also sees one side of the joint, a little darker than the faces (17 .. 21 beside 19 .. 25), so the joint is shallow. Across a joint (1 January 2027; mean over 6 P of height, lowest value between the two uprights) the film reads 0.024 and 0.020 in frame 1 (joints 4/3 and 3/2, between uprights of 0.08 .. 0.12 and beside faces of 0.015 .. 0.020) and 0.008 and 0.007 in frame 2 (uprights 0.012 .. 0.014, faces 0.009 .. 0.010). The model, whose picture is sharper than the film's, has 0.015 and 0.012 in frame 1 and 0.004 in frame 2, beside faces of 0.012 (with the paint before 0.031 and 0.027, and 0.008 .. 0.009) | M (what closes the joint: I) |

Frame 1 also shows thin straight bright lines on the unlit numerals at two heights (Y 25.2 .. 25.7 and 29.7 ..
29.9, 0.3 wide, across panels 5, 2 and 1, also across the diagonal of the 2) and none in frame 2 or on the black
faces: mirror images of narrow lights about 36 degrees above the horizon in a smooth sheet. The rig has no such
lights and the lines are not painted. The pieces have the surface that shows them: a clear smooth front (index
1.49, roughness 0.02). For the camera of frame 1 the mirror image of the key lamp is a disc of radius 8.3 around
X 20, Y 47.6, whose rim passes 2.5 P under the foot of the 4; a surface this smooth leaves the foot dark, as the
film has it. [M lines; I what they are]

The numeral material is 65 % translucent, 35 % diffuse under that front, which is a coat on the outside only: the
light of the lamps passes as through the bare sheet, so the lit 3 keeps its level (patch "panel 3 numeral"). The
diffuse colour is set on the bodies of the unlit numerals in frame 1 beside the black face under the same light:
film sRGB (45 .. 51, 64 .. 67, 75 .. 78) on a face of luminance 26 .. 32, display-linear R/G 0.51 .. 0.58 and
B/G 1.34 .. 1.43 (model 0.53 and 1.36); in linear luminance the bodies are 3.6 .. 4.7 times the face in the film,
whose blacks are lifted, and 4.5 .. 5.1 times in the model. The patches "panel 5 numeral" and "panel 1 numeral"
take the brightest tenth of each face, in the film the brighter parts of the numerals with their mirror lines.
[fit; the reading of the two patches: I]

Glyph polygons (panel-relative, x from the left edge of the panel's box, y from its top edge, on the face): the
half-level contours of frame 1, rectified on the face plane, registered on the inner edges of each frame (taken
as 0.45 .. 12.65) and regularised; see `pipeline/scene/glyphs.py`. Unlit: stems 1.43 .. 1.51, bars 1.38 .. 1.44,
gaps 0.42 .. 0.51, cap line 0.82, base line 12.49. The lit 3 reads 0.1 .. 0.15 heavier in both frames (stems
1.62 .. 1.65, bars 1.51 .. 1.53, gaps 0.31 .. 0.32; stem plus gap is 1.94 as in the others, and it passes
their cap line and base line by 0.04 .. 0.08): the glow of the film around a lit numeral or a heavier cut, the
frames cannot tell, and it is kept as they show it. [M; that the 3 is cut heavier: I]

## Wall and mounting

The board hangs in front of a wall of perforated steel sheets. Everything here is read from frame 1 near the
middle of the picture and checked in frame 2. [M unless marked]

| Item | Value (P) |
|---|---|
| Wall plane | Z = 4.8 + 0.065 (Y - 17.5): the wall leans back by 3.7 degrees toward the bottom |
| Sheet rows | four rows, separated by horizontal channels with centre lines at Y -10.5, 18.02 and 42.5 |
| Sheet seams (X of the gaps) | top and third row 17.63 .. 19.22 and 52.23 .. 53.67; second row 8.93 .. 10.22 and 61.22 .. 62.70; bottom row -16.57 .. -15.48 and 34.93 .. 36.00 |
| Rim of every sheet | a flat member 0.45 wide (flat-topped profile, 0.45 to 0.50 wide at half height, in both frames), standing 0.30 proud of the sheet, its sides reaching back 0.72 to the band between the rims (frame 1 sees the underside of an upper rim 0.5 high from 37 degrees below); lighter neutral grey paint with a satin sheen, uneven along a level rim (dull stretches some 6 P long at the same places on the two rims of a channel, and patches about 1 P long that every rim has on its own), and slight on the upright members; rim centres 1.45, 1.80 and 1.92 apart across the three channels |
| Band between the rims | in every channel and in every upright seam a flat dark face from rim to rim, 0.72 behind the front of the rims, painted a dark blue-grey (linear Rec.709 0.028, 0.043, 0.047). Frame 1 shows its lit strip just above the lower rim of the middle channel at sRGB 18, 27, 28 right of the unit (X 70 to 86) and 14, 22, 24 left of it (X -16 to -6): red 0.57 to 0.58 and blue 1.05 to 1.17 of green, linear (the sheets beside it 0.59 to 0.69 and 0.96 to 1.00), at 0.77 and 0.54 of the level of the sheet; the model's strip reads 17, 25, 25 on both sides. In frame 2, in a light of its own, the band is a neutral to warm grey, 0.53, 0.47, 0.34 (red, green, blue) of the sheet beside it; the frames disagree and frame 1 decided, its light being the rig's [M colour in both frames]. Its finish is taken to be the sheets' own [I] |
| Clamp plates | 1.45, 1.70 and 1.85 wide at the top, middle and lower channel, reaching 0.5 beyond both rims (2.9, 3.25 and 3.37 high; measured 2.75, 3.0 to 3.2 and 3.3), 0.2 thick, with a round bolt head 0.44 across in the middle, painted like the plate (its lit top is 4.3 to 4.8 px wide in frame 1 and 7.4 px in frame 2 on the middle channel), a stud 0.25 high, flat on top, with a tight edge (radius 0.03 [I]), its top 1.65 times as glossy as the plate [I]: top and bottom channel at X -24.3, -3.45, 9.1, 22.4, 50.9, 62.75, 81.4, 93.1; middle channel at -19.1, 5.75, 65.8, 89.9. Three more plates, 3.3 x 1.65, lie across upright seams: one in the bottom row at X -16.03, Y 53.2 (frame 1; its upper edge shows at the lower edge of the front view) and two on the left seam of the top row, 6.25 and 16.0 above the centre line of the top channel (frame 1: 3.15 .. 3.2 wide and 1.6 .. 1.7 high, at Y -17.3 and -27.05 where the rims of that channel read -11.7 and -10.4; model Y -16.75 and -26.5, the upper one above the front view). The other seam of the top row has none from the channel up to Y -30 |
| Caps across the seams of the second row | 3.2 x 0.3 at Y 11.65, X 9.57 and 61.96 |
| Slots | clusters of 2 x 2 slots with round ends (each slot 0.56 x 0.21, 0.26 apart in a row, the rows 0.12 apart: a cluster 1.38 x 0.54), cluster pitch 2.40 x 1.60, centred in every sheet; the sheet is pressed in around every cluster (depth 0.025 [I]) and grimy along the columns of clusters: darker there than between two columns by 0.17 from the top of a sheet to its bottom, on the middle sheet of the bottom row by 0.02 |
| Tubes | two vertical tubes, diameter 0.88 (11.7 to 12.2 px in frame 1), axis at X 3.92 and 61.7, Z 1.4, from above the picture through the unit down to the top of the number panels; where a tube leaves the unit a flat block lies under the unit, 1.8 wide, 1.8 deep with its rear edge at the back of the tube and 0.2 thick (frame 1: an even patch 24 px wide and 13 to 16 px high between the lower front edge of the unit and the tube, no front face; depth and thickness [I]); neither frame shows a collar above the unit or at the panels |

How well this is known:

- The depth of the wall comes out differently by three methods (shadows of the unit and of the number panels:
  4.3 at Y 12 and 6.8 to 7.1 at Y 41; vertical parallax of the rims between the frames: 3.4 at Y -11, 5.4 at
  Y 17.5, 7.6 to 8.8 at Y 41; lateral parallax of the seams: 4.3 at Y 14 and 6.2 at Y 45). One leaning plane
  is used; it is within about 0.5 P of all of them.
- The camera model is a pinhole without lens distortion. Lines that should be straight bend in the rectified
  frame 1 by up to 1.5 P at the lower left corner of the picture, and the two frames disagree by about 3 % on
  heights far from the LED rows. Positions of the rims are taken near the middle of the picture; toward the
  edges of the plate they are good to about 1 P.
- The channels. Between the two rims of the middle channel frame 2 (from 11 degrees below) shows a dark line
  0.10 to 0.15 high under the upper rim and then a brown band down to the lower rim, lighter in its upper
  third (display-linear 0.009, the sheets beside it 0.018) than below (0.0035); nothing in it is black or
  blue-grey. Frame 1 (from 37 degrees below) shows the underside of the upper rim as a bluish tail 0.5 high,
  then 0.4 that is dark, then 0.45 that rises to the level of the sheet before the lower rim; between the
  upright rims of the seam of the bottom row it shows a face at 0.4 to 0.8 of the sheets. One flat face 0.72
  behind the front of the rims gives these heights in both frames (frame 2: 0.20 x 0.72 = 0.14 of underside;
  frame 1: 0.76 x 0.72 = 0.54 of underside, then 0.37 of the face in the shadow that the upper rim casts
  under the key lamp, the rest lit), so every channel and seam is modelled as that face, painted a dark
  blue-grey, with the sides of the rims reaching back to it. [M depth, I that it is one flat face] A bar 0.4 high and
  1.3 behind the rims, the earlier model, lies in the shadow of the upper rim and leaves a black slot from
  the front. Not explained: frame 2 has the band lighter at the top, where a lamp from above puts the shadow
  of the upper rim; and the lit part of the band has the colour of the sheet in frame 1 (sRGB 18, 27, 28
  right of the unit and 14, 22, 24 left of it; the sheets 23, 31, 32 and 26, 32, 32) but is a warm grey and
  half as bright in frame 2 (22, 22, 19 under the upper rim falling to 11, 11, 10 right of the unit; a
  neutral 18 falling to 7 left of it). The colour is taken from frame 1, whose light the rig has: the paint
  (linear Rec.709 0.028, 0.043, 0.047) gives the lit strip 17, 25, 25 on both sides and the part that the
  upper rim shades 5, 12, 18 (frame 1: 2, 11, 15). The brown taken from frame 2 before (0.031, 0.027, 0.015)
  gave an olive strip, 17, 20, 16, and a shaded part of 6, 9, 9. The upright seam at X 9.6 has the same
  face, lit below the unit: 15, 20, 19 in frame 1 (model 16, 23, 23; with the brown 17, 19, 15) and a neutral
  10 in frame 2 (model 9, 16, 18; with the brown 10, 12, 9). In frame 2 the model's band is now bluer than
  the frame's (lit 16, 24, 26 right of the unit and 10, 19, 23 left of it, shaded 5, 14, 20; with the brown
  9 to 17, 12 to 21, 10 to 17 and 6, 11, 12), as the model's rims are there (35, 45, 51; frame 39, 40, 41).
  The lit strip is 2 to 3 pixels high in frame 1 and 4 in the model, and between the tubes and the sign the
  frame has none (9, 10, 12 down to the rim at X 11 to 15, and 13 to 16, 17 to 21, 18 to 21 at X 53 to 60)
  where the model's is its brightest (26, 33, 31 and 24, 32, 30; with the brown 27, 30, 23 and 25, 28, 22):
  the light there, not the paint. The part of the band that the upper rim shades reads 9, 11, 13 and 9, 12,
  15 there in the frame and 5, 11, 15 in the model (with the brown 5, 8, 8). In the front view the lit strip
  reads 12, 21, 24 under the shadow of the upper rim, falling to 9, 14, 14 at the lower rim (with the brown
  13, 17, 15 falling to 10, 11, 8). In the room light of frame 1
  (right of the unit) the underside of an upper rim reads 0.5 of the front of the rim; in the render 0.2.
- The sheets have not aged alike. Tone of each sheet relative to the common paint, from frame 1: second row
  0.86, 1.20, 0.98; third row 1.12, (hidden), 1.20; top row 1.20, 0.97, 0.75; bottom row: the middle sheet
  is 1.40 near its top and 0.78 lower down. Sheets or parts that no frame shows are my choice. [M / I]
- What is behind the slots is not resolved by the frames. A dark back wall 1.4 behind the sheets is my
  choice. [I]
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
  the raking light of frame 2 the sheets are visibly pressed in around every cluster, with fine level creases
  beside the clusters; depth (0.025) and shape of that relief are my choice. [M statistics and colour, I
  relief]
- Upright bands on the sheets. Between the rows of clusters both frames show bands at the pitch of the cluster
  columns: the sheet is darker along the columns than between them. The columns are not 2.40 apart in the
  rectified frames: the slots give 2.55 and 2.61 on two regions left of the unit in frame 1 and 2.21 and 2.29
  on the right wall in frame 2 (the scatter of the cameras, see the slots), so a fold at 2.40 runs out of step
  with them over the 12 to 16 P of a region and loses between a sixth and a half of the bands. Folded at the
  pitch of the slots, the first harmonic of the brightness, as a share of its mean over 3 P, is 11.8 and 8.7 %
  on the left sheet of the third row (frame 1) and 11.7 and 13.2 % on the right sheet of the second row (frame
  2; a third region there, where the slots give no clear pitch, has 6.1 to 8.4 %); folded at 2.40 and taken
  over one pitch, as before, the same regions give 5.6 and 6.3 % and 5.2 to 8.7 %. On the middle sheet of the
  bottom row frame 1 has 0.9 %. The dark side lies on the column in both frames, which are lit from different
  sides: the part of the harmonic that is symmetric about the column is 8.5 and 11.8 % in frame 1 and 11.4 and
  11.7 % in frame 2, the part with a light and a shadow side 0.8 and 1.8 % and 2.6 and 6.0 %, no more than an
  error of 0.2 P in the place of the columns gives. A relief would have a light and a shadow side that swap
  with the light (the pressed relief of the model gives 0.4 % symmetric and 1.9 % one-sided in frame 1), so the
  bands are on the paint. From a column to half-way between two columns the brightness runs from -8 to +15 % of
  its mean in frame 1 and from -9 to +13 % in frame 2, level over the first 0.45 P and rising from there: the
  light stripe is narrower than the dark one. In both frames the stripes run through from the top of a sheet to
  its bottom. Modelled as grime along every column, 1.1 wide and fading out over 0.4 on both sides, darker than
  between two columns by 0.17 (0.02 on the middle sheet of the bottom row) over the whole height of a sheet,
  one column 0.8 to 1.2 times the next, with the tone of the sheet as a whole unchanged. Render, same regions
  and measure (its columns are 2.40 apart): 9.4 and 9.4 % in frame 1 and 10.9 and 9.2 % in frame 2 (9.7 % on
  the third region), -7 to +9 % and -8 to +11 % from a column to half-way. By the fold at 2.40 over one pitch
  the render has 7.9 % in frame 1 and 8.0 to 9.0 % in frame 2, more than the frames by the share that this
  measure loses on them (without the grime 2.0 % and 0.2 to 1.4 %), and 7.6 and 8.6 % in the front view, where
  the mean of a sheet is within 0.3 % of what it is with less grime. Grime of 0.14 fading over 0.6 gave 7.5 and
  7.6 % in frame 1 and 7.5 to 8.7 % in frame 2 (three quarters of the frames'); grime of 0.11 in patches along
  a column gave broken stripes. Sheets that the frames do not resolve are given the same as the three that have
  it. [M amplitude, symmetry and run, I grime]
- The rims. Across a channel frame 1 shows, from the top: the flat front of the upper rim (flat-topped, 0.45 to
  0.50 wide at half height), its underside as a bluish tail 0.5 long, the band between the rims (dark where the
  upper rim shades it, lit below) and the flat front of the lower rim. A half-round front gives a peak half as
  wide and a lower rim half as bright; it was tried and dropped. Along a rim the level changes by about a third
  over 4 to 8 P, on both rims of a channel alike: in spans of 2 P along the middle channel left of the unit the
  peaks of the two rims rise and fall together (correlation of their logarithms 0.83; they differ by 7 of 255
  in the median) and the brightest span is 1.44 times the median. Below 2 P the two rims differ: with the mean
  over 6 P taken off, in steps of a quarter P, their levels correlate 0.55 and -0.07 on the middle channel left
  and right of the board, 0.40 on the lower channel and 0.94 and 0.22 on the upper one (frame 1; part of the
  difference is grain), while their means over 2 P correlate 0.88 and 0.98 on the middle channel. Modelled as
  wear of the rim paint, most of a rim near its clean sheen with dull stretches some 6 P long, at the same
  places on the two rims of a channel and elsewhere on the next channel, and on top of it, for every rim on its
  own, a sheen 0.1 to 1.9 times as strong in patches about 1 P long, a tone that changes in patches nearly 2 P
  long, and fine scuffs. Render, middle channel left and right of the board: 0.58 and 0.70 at a quarter of a P
  in frame 1 and 0.37 and 0.66 in the front view (0.91 to 0.94 with the wear alone), 0.92 and 0.98 for the
  means over 2 P; the medians of the two rims left of the unit are 0.057 and 0.059 (frame 0.055 and 0.056), the
  brightest span 1.4 times the median; rims of different channels correlate -0.03 and 0.10 on average in the
  front view (0.31 and 0.41 before). The patches on the rims of the middle channel left and right of the board
  read 1.17 and 0.83 of the frame's; they take the brightest fifth of their pixels, which is the brighter of
  the two rims. The sheets under them get the same wash (8.5 and 8.6, scene-linear x 1000) and the rims 17.6
  and 11.7 of it, with 10.3 and 11.7 from the dome. What decides the two patches is that the two rims of a
  channel differ in level over stretches of 6 to 12 P in the frames and not in the model. Right of the board
  the lower rim is 1.6 times the upper one from X 67.5 to 79.5 in frame 1 (peaks in spans of 2 P, medians 0.084
  and 0.051) and 1.7 times in frame 2 (0.137 and 0.078), and like it from 79.5 on in both frames (0.025 and
  0.026, 0.049 and 0.051); left of the board the upper rim is 1.25 times the lower one on average and 1.5 to 3
  times left of X -21.5 (frame 1). The logarithm of the ratio of the two rims over spans of 2 P has a standard
  deviation of 0.33 left and 0.23 right of the board in frame 1 and 0.38 in frame 2; in the render 0.05. The
  render has the upper rims at the frame's level (medians 0.056 against 0.051 left, 0.054 against 0.051 from
  67.5 to 79.5) and the lower rims like the upper ones, 0.059 against 0.047 left and 0.050 against 0.084 right.
  Its clean stretches are 1.2 times brighter left than right (the left patch is 11, the right one 16 degrees
  off the mirror direction of the wash), as the upper rims of the frame are (peaks 0.067 to 0.084 and 0.049 to
  0.062). The dull stretches of the model also lie elsewhere than the frame's (frame: dull from X -15.5 to -9.5
  and right of 79.5; model: brightest from -13.5 to -9.5, dull right of 75.5; the two profiles correlate 0.05
  left and 0.74 right of the board), and the wear is a noise in which no place fits both sides (best
  displacement -6 to -8 P on the left, +4 P on the right). A sheen that every rim has on its own over its whole
  length, as every sheet has its tone, would give what the frames show; it is not modelled, and the two patches
  stay as they are. [M, I cause] The upright rims at the seam of the bottom row read 0.3 to 0.45 of the level
  rims next to them in the pool of frame 1 (sRGB 38 to 45 against 64 to 88) and like them outside the pool;
  modelled as the same paint with little sheen on the upright members. [M levels, I cause] The colour of the
  paint is read where there is no sheen: the upright rims are sRGB 38, 45, 47 in frame 1 (render 37, 44, 46), a
  little bluer than the sheet beside them, which makes the paint a neutral grey. The sheen of the level rims in
  the pool is bluer in frame 1 (linear B : G 1.03 to 1.11) than in the render (0.81 to 0.83), where it has the
  colour of the wash lamp. [M]
- The clamp plates read differently at the three channels: 1.43 to 1.57 wide at the top channel (both frames),
  1.60 to 1.80 at the middle one, 1.77 to 1.90 at the lower one (frame 1); 2.75 high at the top (frame 2), 3.0
  to 3.2 at the middle (both frames), 3.3 at the lower channel. The bolt head is round; in frame 2 it has a
  flat top lighter than its plate and a shadow at its lower right, and in frame 1 a top lighter than its plate
  with a shadow under it (numbers below). Modelled as a stud 0.44 across and 0.25 high, flat on top with a
  tight edge (radius 0.03), in the paint of the plate with 1.65 times its sheen on the head. In the pool four fifths of what a plate reflects into frame 1 is sheen, which a face turned 15 degrees
  away loses: a domed head reads 0.3 to 0.8 of the plate; an edge rounded over 0.08 puts a dark ring all round
  the head, which the frames do not show (mean of a ring from 0.6 to 1.25 of the radius: 0.69 to 0.76 of the
  plate in frame 1, 0.77 and 0.83 in frame 2; 0.60 to 0.78 with a head 0.18 high and an edge of 0.10); with the
  tight edge the top is as light as the plate (0.92 to 1.01) and only the side that faces away from the camera
  is dark, in frame 2 the lower right one as in the frame (ring 0.75 to 0.85). Round the head's own centre,
  which lies up to 0.4 P from the model's, frame 2 has the ring at 0.82 of the plate, its darkest tenth at 0.23
  and the top at 1.45 (X 65.8; render 0.82, 0.38 and 0.99), and frame 1 the top at 1.24 to 1.28 (X 9.1; render
  0.92 to 1.04): the ring is the frame's, and the top of the head is lighter than its plate in the frames,
  which that model, a head 0.64 across and 0.12 high in the plate's own finish, did not have. [M]
  Measured again on the plates of the middle channel at X 65.8 and 5.75: the lit top is 4.8 and 4.3 px wide
  and 4.4 and 4.2 high at half level in frame 1, and 7.4 wide and 6.9 high in frame 2 (X 65.8), 0.33 to 0.43
  across (that model: 8 and 11 px). The shadow under the head is 2.5 to 3 px thick in frame 1 (sRGB level 27
  to 34 on a plate of 47) and 3.8 to 5 in frame 2 (15 to 23 on 54), and frame 2 has a band 3 to 4 px wide at
  the right of the head (36 to 51); that model threw 1 to 1.5 px. The top reads 1.29, 1.18 and 1.18 of its
  plate in frame 1 (X 65.8, 5.75, 89.9) and 1.20 and 1.07 in frame 2 (X 65.8, 89.9), sRGB level. [M]
  The head is therefore 0.44 across and 0.25 high: its lit top is 4.3 to 5.0 px wide and 3.6 to 4.0 high in
  frame 1 and 6.0 wide and 7.4 high in frame 2, its shadow 3.1 to 3.3 px thick in frame 1 and 2.8 to 4.7 in
  frame 2. A flat top in the plate's own finish reads 1.00 to 1.04 of the plate at any height, so the top is
  taken to be smoother than the plate, with 1.65 times its sheen [I]: it reads 1.24, 1.23 and 1.25 of its
  plate in frame 1 and 1.25 and 1.30 in frame 2 (1.10 at X 5.75, which that frame does not resolve). A paint
  1.4 times lighter with 1.6 times the sheen read 1.30 and 1.32 in frame 2. Not matched: the frame's 1.07 at
  X 89.9 in frame 2; the depth of the shadow in frame 1 (level 11 to 18 in the model, 27 to 34 in the frame),
  where in frame 2 it is as deep as the frame's (16 to 18; frame 15 to 23); the band at the right of the head
  in frame 2, 2 px wide at 12 to 27 in the model where the frame has 3 to 4 px at 36 to 51 (about the same
  darkness in all); and the edge of the head that faces the key carries a glint one pixel wide in frame 1
  (level 79 at X 65.8), where the frame's head has its peak of 66 left of its middle. The sizes of the plates
  follow the readings at the head of this item. They are sizes on the fitted wall plane:
  the slot pitch read the same way scatters by 5 to 10 % between regions (2.16 next to the top channel in frame
  2), so plates of one size, about 1.7 x 3.1, are not excluded. [I that they differ] In frame 1 the plates near
  the mirror direction of the wash read brighter than the frame's: 1.34, 1.55 and 1.63 at X -3.45, 9.1 and 22.4
  of the lower channel, and 1.2 to 1.6 on the plate across the seam of the bottom row; the plates at -19.1 and
  65.8 read 0.95 and 1.01 and the one at 89.9 0.78. One paint does not give all of them: with less sheen and a
  lighter paint (albedo 0.0975, specular level 0.40) the three of the lower channel come to 1.06 to 1.12 but
  the plate at -19.1 falls to 0.82, and outside the pool the plates then read 1.6 times the sheets, where the
  frame has them alike. [M]
- The seam of the bottom row at X -16 in frame 1. The patch over it (wall L 44-54) reads 1.22, and neither the
  sheets nor the band of the seam are the cause. The patch is laid out on Z = 5, and on the wall, which is at Z
  6.5 to 7.1 there, it covers X -18.4 to -10.4 and Y 43.1 to 52.8. Its upper 1.4 P hold the lower rim of the
  lower channel and what frame 1 sees under it in the render (rim fronts at Y 41.5 and 43.4) and sheet in the
  frame, where the channel lies 0.9 to 1.15 P higher at the seam (rim fronts at 40.6 and 42.3 from X -18.5 to
  -10.4 and at 40.9 and 42.6 from -9 to -4.5, against 41.5 and 43.3 from 12 to 20: the bend of the rectified
  frame 1 toward its lower left corner, see above). That strip reads 1.68 and adds 0.13 to the patch; the upper
  0.4 P of the plate across the seam add 0.02. Between them the sheet right of the seam reads 1.05 (0.99 away
  from the seam and 1.21 in a strip 1.2 wide beside it, where the frame is darker), the upright rims 1.15 and
  1.00, the strip of sheet 0.5 wide left of the seam 1.34, and the band of the seam 0.0052 against 0.0043,
  which is the frame's black floor and no target. [M]
- The tubes. Between the unit and the panels the lit side of a tube brightens downwards in frame 1 (peak sRGB
  41 and 44 at Y 12.5, 45 and 52 at 14.5, 52 and 58 from 18.5 on, left and right tube), 5 to 9 px wide at half
  height on a tube 11.8 px wide and 2.6 to 5.5 times the wall beside it; in frame 2 it is level (42 to 45 and
  50 to 53). Above the unit the tube is as dark as the sheets (1.1 to 1.6). A paint with a sheen that matches
  the pool is about twice too bright above the unit (albedo 0.054, roughness 0.65, specular level 1.8: 2.26), a
  matt mid-grey that matches the pool 3 to 4 times. So the tube is a dark matt paint (albedo 0.0376, 0.0536,
  0.0544 red, green, blue; roughness 0.75, specular level 0.5), which the room alone brings close above the
  unit (1.16 at 2000 px, 0.95 on the half-size picture, where the frame reads 0.0040), and the key lights it
  between the unit and the panels through openings no wider than the tube (`KEY_TUBES`). The matt tube is lit
  wider than the frame shows (on average 7.9 against 6.7 px at half height on the left tube, 6.6 against 6.0 on
  the right), so the run of the key is set on the mean over the width of the tube, band by band, one run for
  each tube. In bands of two units from Y 10.6 down frame 1 reads 13.2, 20.2, 20.8, 20.5, 20.8, 21.2 on the left
  tube and 16.1, 21.8, 24.3, 24.5, 25.3, 28.8 on the right (display-linear x 1000): a tube reaches its full
  level two to three units under the unit and is level from there on, and the right tube gains an eighth over
  its last two units. The model reads 0.95 to 1.01 of that on the left tube and 0.92 to 1.01 on the right; by
  half units from Y 10.9 on 0.93 to 1.08 and 0.91 to 1.06, but 0.86 at Y 21.4 to 21.9 on the right tube, where
  a rim of the wall passes behind it in the frame, and 0.57 and 0.45 in the first half unit under the unit,
  which lies in the unit's shadow in the model and is lit in the frame. The peaks of the lit streak read 0.97
  to 1.11 of the frame's on the left tube and 0.93 to 1.05 on the right. Frame 2 agrees on the run (both tubes
  level from Y 12.6 on) but not on the side the light comes from. Its camera sees the left tube from 50 degrees
  to the right; the frame has that tube lit about the middle of the width it sees (peak at X 3.95 on the plane
  of the axes, 0.9 wide at half height), and the model, lit from 8 degrees left, has its streak at the left limb
  (X 3.45) and the right 0.4 of the width in the tube's own shade (2 to 5 against 14 to 21). So in frame 2 the
  model's left tube reads 0.59 to 0.87 of the frame in the mean over its width while its streak is 1.14 to 1.38
  times the frame's; the right tube, seen from 26 degrees, reads 0.82 to 1.07 from Y 12.6 on. That is the light
  of frame 2, which comes from nearer its camera, and the key is not bent to it. Over their lit
  length frame 1 has the tubes at sRGB 34, 41, 40 (left) and 36, 46, 44 (right), linear R : G 0.72 and 0.67 and
  B : G 0.93 and 0.95: the colour of the lit wall, although the key that lights them here is warm. A neutral
  paint (0.051, 0.051, 0.048) gave R : G 0.90 and 0.91, so the paint has the cast of the sheets (red 0.74,
  green 1.05, blue 1.13 of that grey), which gives sRGB 33, 40, 40 and 37, 45, 43: R : G 0.69 and 0.71, B : G
  0.96 and 0.91. The two tubes differ in the frame, by 0.05 in R : G, and the paint lies between them; with red
  0.76 and blue 1.10 the left tube was right (0.71, 0.94) and the right one 0.06 off in both (0.73, 0.89). [M
  profile and colour, I paint]

## Light, colour and materials (calibrated against the frames)

Method: every lamp of the rig is rendered into its own light group from the two reference cameras
(`pipeline/scene/render.py --split-lights 1`), the weighted sum is developed with the display transform and
compared with the frames on matched patches in board coordinates (`pipeline/scene/calib.py`,
`pipeline/metrology/patches.py`). Values below are display-linear luminance ratios render / reference; 1.00
is a match.

The two frames are not lit alike. With the rig fitted to frame 1, frame 2 reads 0.91 and 0.37 on the wall
beside the unit (left, right), 1.60 and 1.79 on the wall below it, 1.47 to 1.75 on the panel frames beside
black faces at 1.92, 2.97 on the lip of the unit, 2.61 and 1.66 on the face under the windows of HOURS and
SECONDS, 1.76 and 2.08 on the LED cores, 1.91 / 1.46 on the dark window glass and 1.20 / 1.32 on the label text
(1 January 2027, 2000 x 1054, 64 samples, the merged scene; on 27 December 2026 the panel frames read 2.5 to
3.2). In frame 2 the pool of light on the wall sits higher and further right, and the
face of the unit darkens downwards where in frame 1 it brightens. Frame 1 is the lighting reference; frame 2
is used for geometry, for the LED dot profile, for the halo on the glass and to tell light from paint: a
pattern that both frames show is in the paint, one that only frame 1 shows is in its light. The frames of
the number panels stood out of this list: the black faces beside them, in the same plane and the same light,
read 1.4 in frame 2, so against their neighbours the frames were twice too bright there. That was the sheen of
their paint, taken for paint. With a dark paint under a glossy coat (see Number panels) the boxes on the panel
frames read 1.40 to 1.72 in frame 2 (1 January 2027, 64 samples, crop of the lower assembly; 2.66 to 3.33 with
the paint before at the same settings) beside a black face at 1.92; read where the members lie, a member is
1.50 times its face in the model and 1.34 to 1.47 times in the frame. [M; the choice of frame 1 is mine]

Rig (`pipeline/scene/build.py`, `RIG`):

| Light | What it is | Constrained by |
|---|---|---|
| `key_pool` (emitter `room.key`) | warm spot in front of the board, 8 degrees to the left and 27 degrees up, shuttered to the unit, the sign, the faces of the number panels and the two tubes between the unit and the panels (the painted frames of the panels and the frame under the sign take it from `key_frames`) | frame 1: labels, rails and sign are lit warm; the shadows on the unit; the levels in the table below [M] |
| `wall_wash` (emitter `room.key`) | a second lamp at the same place (0.288 of the key) that lights the wall and what hangs in front of it, below a soft slanted border | frame 1, see below [M] |
| `key_frames`, `wash_frames` (emitter `room.key`) | the key and the wash once more (same place, size, colour and strength), shuttered to the painted frames of the lower assembly: the frames of the number panels, the open frame under the sign and, for the wash, the joints. They light these members and are not mirrored in them (hidden from glossy rays); `key_pool` and `wall_wash` are shut off the same members, so on matt paint the light is what one lamp gives | frame 1: for its camera the mirror image of the key lies 10 P below the number panels, its rim 2 P below their lowest members. Mirrored in the glossy coat, key and wash put 0.21 to 0.26 and 0.05 to 0.08 (scene-linear) on the lowest member of panel 4 and 0.09 to 0.17 on the lower ends of the uprights beside it, five to ten times the paint (a render with both mirrored); the frame has 0.022 to 0.045 on the lowest members of panels 5 and 4 [M]. Why lamps that the shadows place there do not show in the coat is not known (their true size and place, or a coat less smooth than assumed); the split is a device of the model [I] |
| `long_lamp` (emitter `room.key`) | what the glossy coat of those frames and of the frame and face of the sign mirrors in frame 1: an area lamp 184 x 70 P at 340 P, 2 degrees to the left and 36 degrees up, in the mirror direction of the camera of frame 1; `rel` 0.363 (a radiance of 3.4 at the default strength of `room.key`, where the key gives an irradiance of 0.93 on a member), colour (0.942, 1.0, 0.707). Shuttered to those members and the face, each opening with the image its member shows along its length (`LAMP_*`). Mirrored only: hidden from diffuse rays | frame 1: the levels of the members at 162 stations, the hue of the bright ones, the ramp on the red field of the sign; frame 2: none of it [M]. What it is, its place beyond "where frame 1 mirrors", its size, why its image differs from member to member, and that it adds no light of its own [I]; see The long lamp below |
| `fill_room` (emitter `room.fill`) | the room as a dome: dark above the eye line, cool and brighter below | level and colour of the unlit wall, what the glass and the glossy faces mirror [M level, I distribution] |

Direction of the lamps. Frame 1 gives it by the shadow of the number panels (the wall is dark down to the
lower channel: elevation 26 to 28 degrees) and the shadows of the two tubes (a dark band to the right of each
tube: azimuth 8 to 9 degrees from the left). A compact lamp between about 31 and 44 degrees of elevation
would show as a mirror image in the glossy number panels in frame 1, which the key does not. (Something else
does stand there: the long lamp, below, at 36 degrees, which the painted frames mirror and the smooth fronts of
the unlit numerals show as two thin lines; the black faces are matt and show neither.) The shadow of the
unit on the wall is shorter in the frame than this direction makes it. Where the lit wall begins below the
unit (half of its level, and the full level in brackets), 1 January 2027, frame 1 against the rendered
frame: left of the sign 1.8 to 1.9 P below the unit (2.2 to 2.4) against 2.4 (2.8 to 3.0), right of the
sign 1.5 against 2.4, right of the right tube 1.25 against 2.4. A lamp 14 to 21 degrees up would give the
frame's edge, and it slants where the model's is level. The rig keeps one direction; the strip of wall
under the unit that is lit in the frame and dark in the model, 0.5 to 0.65 P high on the left and 0.9 to
1.2 P on the right, is a known difference. [M]

The key on the board (`KEY_MASK`). Every part has an opening on its front, and each opening carries the
level frame 1 asks for there, as a factor on the lamp. It is read from one render with even openings, split
by lamp: the factor is what the key has to be multiplied with so that the developed sum reads like the frame.

| Part | Key | Read from |
|---|---|---|
| unit, along Y (`KEY_RUN`) | 0.16 at the top edge (Y -8), rising evenly to 0.65 at Y -1 and to 1.28 at Y 8, 1.0 at the lower edge | the face beside the windows, one paint: in frame 1 it brightens downwards from 0.0137 (Y -1.5) to 0.0240 (Y 8.5) and turns from the blue of the room (B/G 1.22) to neutral (1.04); in frame 2 the same face darkens downwards (0.0198 to 0.0094). Solved on eleven heights: 0.63 at Y -1, 0.95 at 4, 1.25 at 8, 1.11 at 9. Above the windows the slope goes on to the top edge, which the colour of the bare metal shows: in frame 1 the rails turn from R/G 0.94, B/G 0.86 at Y 2.5 to 0.86 and 0.90 at the upper edge of the windows, 0.78 and 1.11 half way up the labels and 0.74 and 1.17 at their top, and the strip along the top reads 0.75 and 1.24, the blue of the room. Under a key that stays at 0.65 above the windows the same metal read 0.94 and 0.97 at every height (three quarters of its light was the key) and asked for half its tone beside the labels; under the slope continued it reads 0.78 .. 0.83 and 1.09 .. 1.16 at the top of the rails and 0.69 .. 0.73 and 1.21 .. 1.25 on the strip along the top (full render of frame 1, 1 January 2027), and the metal has one tone from top to bottom (0.87 to 1.15 on the rails) [M; that it is the key that falls off and not the metal that changes: I] |
| unit, along X (`KEY_ENDS`, `KEY_CORNER`) | 0.53 left of X -3.6, 0.62 at X -2, full from X 10 to 59.5, 0.74 to 0.66 at the right end; a soft patch takes up to 18 % more off towards the upper left corner of the window band | the face under the windows: in frame 1 it reads at the left end 0.74 of the strip next to it and 0.67 of the face further in, at the right end 0.80 falling to 0.70; frame 2 has neither step (1.03 of the strip next to it at the left end; 1.02 to 0.92 at the right). Left of the DAYS window the face and the end strip beside it, two paints, both read too bright under a key that is level from X -2 on (face 1.30 at the upper edge of the window, 1.16 half way down, 1.08 at the lip; strip 1.33, 1.06, 1.08); with the fall to X -3.6 and the patch the face reads 1.14, 1.09, 1.06, 1.04, 0.99 [M] |
| sign (`KEY_RUN`) | 0.80 at its upper edge, 0.88 from Y 16.5 on | the letters: 6 % brighter below Y 16 than at 14.5, then level; render / frame along Y 0.94 to 0.98. The red field has a stronger run of its own (R 0.226 at Y 14.5, 0.282 at 16.3, 0.262 at 18.7) which the letters do not share, so it is not in the light; frame 2 has the field even along Y, so it is not in the paint either (see DEFCON sign, Red field), and it is not modelled [M] |
| frame under the sign (`KEY_STAND`) | 1.5 on all members (on `key_frames`) | frame 2, where the coat mirrors no lamp: its members read 0.018 on average (top member 0.014, left upright 0.013, post 0.019, right upright 0.0205, lower member 0.023) against 0.013 on the members of the frames of panels 4 to 2 under them (0.0155 on their top members), and 1.87 times the black faces under them where the panel members read 1.34 to 1.47 times theirs. Both lie at the black floor of the film, which stretches ratios; the key is set for members 1.2 times those of the panel frames, the lower end of what the film gives (model: 1.21 times the panel members, 1.80 times the faces). The 1.42 before was read in frame 1, where the brightness of these members is the image of the long lamp [M; the lower end: my choice] |
| number panels (`KEY_PANELS`) | 1.1 on all five | unlit numerals 1.25 (5), 0.97 (4), 1.22 (1), black faces 0.96, 1.15, 1.16. No run along the row. Panel 2 asks for 1.6 on both and is left out [M] |
| tubes (`KEY_TUBES`, a run for each tube) | left tube 0.30 at Y 11.4, 0.48 at 12.4, 0.84 at 13.4, 0.96 from 14 on; right tube 0.36 at Y 12.4, 0.83 at 14, 0.97 at 15.4, 1.05 at 20.4, 1.30 from 21.4 on | the tubes, see Wall and mounting: solved on the mean over the width of the tube in frame 1 by half units, first from a render with the lamps apart, then corrected once on a render with that run. Down to Y 11.4 on the plane of the axes the tubes stand in the shadow of the unit [M] |

The bays of the frame under the sign have no opening. One lamp with one pool does not explain these levels:
the narrow parts (tubes, frame members) ask for 1.1 to 1.4 where the faces between them ask for 0.9 (letters
at Y 18.7) and 1.1 (panels). [I: sheen of the narrow parts, or more lamps than two] For the frame members it is
both: what frame 1 shows of them is the mirror image of another lamp (the long lamp, next), and frame 2 gives
their key.

The long lamp (`long_lamp`; `LAMP_PANELS`, `LAMP_STAND`, `LAMP_SIGN`, `LAMP_SIGN_FACE`). Measured: frame 1 shows
the painted frames of the lower assembly two to nine times as bright as their paint (0.016 to 0.021,
display-linear). The top members of panels 4 to 2 read 0.06 to 0.17, the two uprights between panels 4 and 3
0.16 and 0.14 at the top and 0.054 and 0.057 at the bottom, the members of the open frame 0.06 to 0.15 and the
bottom member of the frame of the sign 0.105 to 0.141, while panel 5 and the right end of panel 1 stay at 0.02
to 0.05. The bright members are warm (R/G 0.88 .. 0.96, B/G 0.62 .. 0.75). The red field of the sign brightens
towards its lower edge where its letters hardly do. Frame 2 has none of it (members 1.3 to 1.9 times the black
faces). The brightness jumps from one frame to the next: in the top cells of neighbouring uprights 0.161 on
panel 4 and 0.143 on panel 3, 0.115 and 0.092 between panels 3 and 2, 0.047 and 0.036 between 5 and 4. [M]

Inferred: a mirror image in a glossy coat, of something long and bright above the camera of frame 1. The model
has an area lamp in the mirror direction of that camera, large enough (30 by 12 degrees) for every member to
find it there: the mirror rays of frame 1, from the sign down to the lowest members, meet its plane inside the
rectangle (up to 79 of 92 P sideways and 25 of 35 upwards), those of frame 2 pass 14 degrees or more beside it
and those of the front view 30 degrees below. What a member shows of it is a factor along its length on an
opening of its own, solved at 144 stations on the panel frames and the open frame and 18 on the frame of the sign
(windows 0.2 P wide on the centre line of a member, every 2 P along the panel frames and 3 P along the open
frame; the film's members lie up to 0.56 P from the model's and are read where they lie) in two passes: the
factor is what the lamp's pass has to be multiplied with so that the developed sum reads like the frame. That
the image differs from frame to frame would follow from plates that are not exactly in one plane; the model
keeps them in one plane and carries the difference in the factors. Strength: the brightest station (top member
of panel 3, X 29 to 31) reads 0.168; less the paint that is 0.149 scene-linear, which the coat (reflectance
0.044 at 36 degrees) gives for a radiance of 3.4. Colour: solved from the hue of the bright members; the wash is
within 5 % of it. The bottom member of panel 3, lit by its numeral, is not fitted: it takes 0.85 of the line
between the lower ends of its uprights. The lamp is shuttered off the numerals and the black faces. The unlit
numerals, whose fronts are smooth, show two thin bright lines from this direction in frame 1 and no veil (see
Number panels), so the real lamp is narrower than the rectangle here, or the frames spread its image; and the
black faces of panels 3 and 2, under the brightest members, read 0.0154 and 0.0155 in frame 1 where those of
panels 5, 4 and 1 read 0.0107, 0.0123 and 0.0114: the excess goes with the brightness of the members around
them, as a weak broad sheen of the same lamp on the faces would, or the glare of the film around bright parts.
Neither is modelled. [I]

The lamp is mirrored only. As the image shows it, the bright part of the real lamp is 12 to 17 degrees long and
4 to 5 high (depending on how far away it is) at two thirds of that radiance: it would add 3 to 6 % to the
irradiance of the key on a member (0.93), light that the fitted key, wash and dome already hold. The rectangle
of the model is a carrier for the image with seven times that solid angle; its diffuse part would add up to 30 %
of the key on the brightest members, so it is hidden from diffuse rays. [I] A lamp is kept out of mirror images
or out of the light on matt surfaces by the ray visibility of its object, which is linear in the emitter: Cycles
takes no notice of the Specular and Diffuse factors of a light (a test plane of roughness 0.15 under an area
lamp reads 0.748 with either factor at 1 or at 0; hidden from glossy rays the lamp leaves 0.088 on it, hidden
from diffuse rays 0.672). Rendered with `room.key` alone and with `room.fill` alone, a crop of the sign and the
open frame in frame 1 adds up to the render with both within 0.02 % over the crop and 0.12 % on single members
(64 samples, not denoised; tiles of 32 pixels 0.99 to 1.015). [M]

Result (1 January 2027, crops of the lower assembly, 64 samples). Frame 1: all 144 stations of the panel frames
and the open frame 0.98 to 1.03 of the film; the same members in coarser boxes at fixed places (whole top and
bottom members, uprights in thirds) 0.78 to 1.07; frame of the sign: bottom 0.99 .. 1.01, right 0.99 .. 1.03,
top 0.90 .. 1.03, left (no image) 1.24 .. 1.47. Numerals, black faces, tubes and wall, before against after in
the same crops: 0.99 to 1.00 in boxes in both frames, and outside the painted frames and the sign no tile of 32
pixels differs by more than 2.8 % in frame 1, frame 2 or the front view (0.999 to 1.001 over the whole crops).
From the front the lamp shows only as a line one pixel wide on the rounded upper edges of the horizontal members
(0.3 % of the pixels of the crop of the lower assembly, 0.001 to 0.003 where the picture has 0.008 to 0.045).
[M]

The pool on the wall (`WASH_MASK`). Read the same way on cells of the wall, the wash is needed at this share
of its level in the pool: left of the board 0.06 at Y 7, 0.18 at 9, 0.26 at 11, 0.45 at 13 and 1 from 15 on;
right of it 0.1 at 9, 0.4 at 11, 0.8 at 13. So the border is slanted (the pool is full below
Y = 14.5 - 0.0218 X on the wall plane) and has a long foot: a quarter of the level 3 P above that line,
nothing 8.5 P above it. Right of the board the pool is 1.17 times as bright as left of it. Around the sign
it is brighter still: on the sheet under the unit frame 1 reads 0.017 to 0.018 (display-linear) within some
8 P of the sign on both sides, 0.015 to 0.013 from the right tube to the right end of the unit, and 0.010 in
the pool left of the left tube and right of X 75. The mask has three Gaussian patches for that: a narrow one
on either side of the sign (centres X 14 and 52, 3 P wide, +75 %) and a wide one right of it (centre X 64,
8 P wide, +75 %), all centred at Y 16.3 and 9 P high; with them the cells of that sheet read 0.90 to 1.14
of the frame on both sides of the sign (before, with one patch right of the sign, 0.63 to 0.82 left of it,
and the front view showed the wall right of the sign 1.6 times as bright as left of it). Cells of 3 P carry
about 20 % of scatter from the phase of the slot columns. The third row shows no fall-off to the right up
to X 93; the second row is darker right of X 84 in the frame (0.64 to 0.92 of the level), which is not
modelled. Rays of the wash that pass the two bays of the frame under the sign would light the wall behind
them, which the front view sees as a lit band and frame 1 does not see at all; frame 2 shows the wall behind
the bays dark and even (0.0032 to 0.0035 with no lit strip above the lower member), so the wash is shaded
there. The patches beside the sign would also reach the two ends of its face (a fifth more wash on the left
end of the red field, a sixth on the right), where frame 1 asks for none: with them the ends read 1.07 and
1.09. A partial shade over the sign (`WASH_SIGN`: 0.28 of the wash left out at its left edge and 0.24 at its
right edge, none from X 22.5 to 46) brought them to 1.02 and 1.04 when it was fitted; in the patch table below,
after the later changes of the sign, they read 1.05 and 1.03. These are properties of the lamp that the
frames show but do not explain (barn doors, a second lamp); they are modelled as a mask on the lamp. In the
pool the wash gives about half of the light on a sheet, the dome the other half. [M shape, I cause]

The dome (`DOME_REL`, `DOME_UP`, `DOME_EL`). Below the eye line the room gives a radiance of 0.00228 per unit
of `room.fill`, above it 0.15 of that; the change lies between 4 degrees above and 25 degrees below the
horizontal, seen from the wall. The front camera mirrors elevations of +2 to +5 degrees in the windows and
-3 to -7 degrees in the number panels, so the windows mirror the dark part and the panels the lower edge of
the glow. What the dome alone lights reads 0.98 to 1.08 in frame 1 (wall above and left of the unit 0.98 and
1.00, wall L -8-4 and the rims top right 1.07, the clamp plate top right 1.08), with no pattern across the
wall that another shape of the dome would follow; its shape was kept, its level and colour come from the
balance below. [M level, I distribution]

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
there. That fits one dark paint, matt to satin on the sheets and satin on the plates, a dark matt paint on the
tubes, which the key lights in the pool (see Wall and mounting), and a lighter satin paint on the rims whose
sheen changes along a rim (specular level 0.8 to 2.1 with roughness 0.56 to 0.47, and 0.1 to 1.9 times that
in patches that every rim has on its own) and is slight on the upright members (0.25 to 0.56). A glossier
rim paint (roughness 0.3 and 0.36) was too bright near the mirror
direction and too dark away from it, and uneven roughness alone leaves the rims even, because the lobes of a
rough and of a smooth paint cross at the angle frame 1 looks from. [M ratios, I paints]

Blacks. The darkest pixels of frame 1 are not black: the 0.01, 0.1 and 1 % points of its luminance are
0.0007, 0.0012 and 0.0018 (frame 2: 0, 0.00004, 0.00013). The fit takes frame 1 as it is, so this veil, about
a quarter of the level of the unlit wall, is part of the matched picture. [M; keeping it is my choice]

Balance. `calib.py fit` with its nine free parameters ends at an RMS log error of 0.29, but two thirds of its
cost is the blue channel of the LED cores (frame sRGB 208, 47, 33, render 202, 37, 11), which no room light
sets; it answers with a blue key and a yellow wash (key B x 1.37, wash B x 0.40) and was not adopted. The
same fit without the patches the room light does not set (LED cores, dark glass, label text, lit numeral, the
bent rim patch) starts at 0.106 and ends at 0.098 with key x 1.08, dome x 0.96, wash x 1.035, dome colour
R x 0.954 and B x 1.016, wash colour R x 1.058 and B x 0.976. Dome and wash were taken over. The key was not
raised as a whole: the surplus is asked for by the rails, the access panels, the unlit numerals and panel 2,
whose paints are in question (below); the run on the unit was raised by 5 %, where the face read 0.96 to
1.00 before (0.99 to 1.03 after that). [M]

Patch table of frame 1, 1 January 2027 (2000 x 1054, 96 samples, default strengths, the scene with every change
of that day and the camera with its fitted centre; 51 patches, each the mean or a percentile of one box in board
coordinates, read at the same place in the frame and in the render):

| Patch | Ratio | Patch | Ratio |
|---|---|---|---|
| label text DAYS / SECONDS | 0.98 / 1.03 | sign red left / right | 1.05 / 1.03 |
| label plates SECONDS / DAYS | 0.59 / 0.52 | sign letters | 0.99 |
| cell paint HOURS low / SECONDS low / MIN side | 1.00 / 1.02 / 0.99 | numeral 3 (lit) | 1.00 |
| rails 2 / 3 | 0.98 / 1.00 | numerals 5 / 1 (unlit) | 0.85 / 0.92 |
| window glass, dark, DAYS / SECONDS | 0.56 / 0.57 | panel black 5 / 2 | 1.09 / 0.77 |
| LED cores SECONDS / DAYS | 0.98 / 0.99 | panel frames 5-4 / 4-3 / top of 4 | 1.47 / 1.28 / 1.03 |
| unit top strip / band above the labels | 1.12 / 0.79 | sign frame top / frame under the sign, top member | 1.16 / 1.03 |
| unit lip | 1.04 | bay of the frame under the sign | 0.45 |
| trim left / right | 1.04 / 1.32 | tubes in the pool left / right; above the unit | 1.03 / 1.00; 1.16 |
| wall outside the pool: right near / above unit / left / L -8-4 | 1.03 / 0.98 / 1.00 / 1.07 | wall in the pool: low left / L 8-14 / L 20-34 / L 44-54 / R 20-26 | 0.86 / 0.91 / 1.02 / 1.22 / 1.00 |
| rims: mid L / mid R / low L / top R | 1.17 / 0.83 / 0.43 / 1.07 | clamp plates: mid 65.8 / mid -19.1 / top 81.4 | 1.01 / 0.95 / 1.08 |

32 of the 51 lie within 0.90 to 1.10 (31 before the changes of that day, when the boxes on the painted frames read
4.27, 1.33 and 0.88 and the one on the top member of the sign's frame 1.52). These boxes stand at fixed places; the
frame's uprights lie up to 0.56 P from the model's, and read where they lie the members are within 3 % (see The
long lamp). The other 19, and why each is left so (a paint is not bent into place with the light, and a patch is
not moved to where it reads well):

- No ratio to aim at, the frame is at its black floor there (below about 0.008; see Blacks): the two label
  plates, the dark glass of the two windows, the band above the labels, the bay of the frame under the sign,
  the tube above the unit. [M]
- Something is there in the frame that the model does not have. The upright between panels 5 and 4 (1.47 in
  the table) was taken to lie in the shadow of the flag; it is a pair of members that mirrors little of the
  long lamp (0.026 to 0.047 in the frame; 0.99 to 1.01 of that at its stations, read where the members lie). The pole
  of the flag stands in the patch `wall low left` (0.86; cells
  with the pole read 0.018 to 0.034, the sheets 0.011). The patch on the unlit 5 (0.85) takes the brightest
  tenth of its face, which in the frame is the mirror lines on the numeral (see Number panels); the bodies of
  the numerals are matched there. [M]
- The box does not lie on the part in the frame. Thin parts lie 0.1 to 0.4 P away from where the camera of
  frame 1 puts the model's (see Reference cameras), and at the lower left of the picture up to 1.15 P, so a
  box on the model's part holds the part's edge and what lies beside it in the frame. Read where each lies in
  its own picture: the right end strip 0.94 to 1.11 by units of height (patch 1.32; the frame has the strip
  0.2 further left), the top strip 0.87 to 1.01 in boxes 0.16 lower (patch 1.12), the
  two uprights between panels 4 and 3 0.99 and 1.00 (patch 1.28; 0.2 to 0.3 further left), the sheet right
  of the seam of the bottom row 1.05 (patch `wall L 44-54` 1.22, whose upper 1.4 P hold the lower rim of the
  lower channel in the render and sheet in the frame; the same bend of the rectified frame takes `rims low L`,
  0.43, off its rim). Details under Countdown unit, Number panels and Wall and mounting. [M]
- Frame of the sign (top member 1.16 in the table, 1.02 at half the size of the picture: the box is as thin
  as the member). Resolved in frame 1 for three members: with the image of
  the long lamp the bottom member reads 0.99 .. 1.01, the right one 0.99 .. 1.03 and the top one 0.90 .. 1.03
  where they lie (before 0.49, 1.05 and 1.45). Remaining: the left member, 1.24 .. 1.47 in frame 1 and 1.59 in
  frame 2, and in frame 2 the top member 0.77 and the bottom one 1.41. No one paint gives the four (see DEFCON
  sign). [M, I cause]
- Rims of the middle channel (1.17 left of the board, 0.83 right of it). The patches take the brighter of
  the two rims. In both frames the two rims of this channel differ in level over 6 to 12 P (right of the
  board the lower one is 1.6 to 1.7 times the upper one from X 67.5 to 79.5, left of it the upper one 1.25
  times the lower one); the model gives every rim a sheen of its own only in patches about 1 P long, so its
  two rims read alike (0.056 and 0.059 left, 0.050 and 0.054 right). The sheets beside them are matched
  (1.00 and 1.03). A level per rim would be a tone per side of the board and was not built. [M]
- Panel 2 (black face 0.77). In the frame this panel is lighter than the other four, face and numeral; it
  asks for 1.6 times the key on both and is left out of the light. [M]

The tonal spread of a sheet between the slots (5 % point / median) is 0.75 to 0.87 in frame 1 and 0.73 to 0.86
in the render; how dark the slots read against the sheet agrees once the render is blurred like the frame (0.6
to 0.75).

LEDs. Round red diffused lamps, 0.62 P across (12 mm at the assumed scale), each modelled as one domed surface
that emits most at its apex (`mat_led`: 0.25 of the apex level at the edge of the dome, falloff power 2.1, beam
0.8). Dot profiles measured over all lit dots, display-linear, after the camera blur fitted per frame:

| | Frame 1 | Render | Frame 2 | Render |
|---|---|---|---|---|
| centre R | 0.661 | 0.670 | 0.357 | 0.348 |
| width at half height (P) | 0.57 | 0.59 | 0.47 | 0.50 |
| R flux within 0.95 P | 0.461 | 0.462 | 0.164 | 0.166 |

Frame 2 needs the LEDs at 0.38 of their frame 1 level relative to the key: in that shot they are 2.6 times
dimmer or the key is brighter. The render columns above are from the strength fitted to each frame (6.6 for
frame 1). The product uses 4.0 (`DEFAULT_VALUES`), the geometric mean of the two fits, because at 6.6 a fifth
of the lit pixels of the front view clipped in red. At 4.0 the dot centres of the render read 0.98 and 0.99 of
frame 1 without the camera blur (LED cores in the patch table). [M; choice mine]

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

Other materials: label sheets matt black (roughness 0.85) with translucent cream letters; face and strip paint dark
slate with mottling and no chips (the frames show continuous wear, no white flecks); rails, top strip, end strips and
the lip under DAYS and SECONDS bare metal where their paint is worn off, with soft blotches, grime, chips and
remains of paint where the frames show them (the end strips: an even mottle); panel faces matte black
with the numerals set in flush as pieces of a white translucent sheet (see Number panels); sides of the sign box and
of the panel boxes a neutral dark satin paint (their undersides read sRGB about (12, 20, 28) in frame 1, in the cool
light of the room); the lit numeral is warm white (lamps behind, colour 1.116, 0.990, 0.604 in Rec.2020 linear; the
lit 3 reads sRGB 174, 178, 156 against 174, 176, 154 in frame 1). [M colours, I detail]

Number panels. Twelve small lamps in a white box 2 P behind each face, in three columns and four rows that reach
from behind the upper bar of the numeral to behind its lower bar. Only the lit 3 is seen in the frames: on the
plateau of its upper bar frame 1 reads 0.369 and on that of its lower bar 0.397 (display-linear; model 0.374
and 0.387). Over its whole pieces the model reads 0.394 (upper bar), 0.418, 0.410 and 0.409 (lower bar); with
nine lamps in three rows it read 0.354, 0.407, 0.388 and 0.330. The lamp layout is my choice, made for that
evenness and so that the five numerals light alike: from the front, all five lit, the mean brightness of a
numeral relative to the 3 is 1.00 (5), 1.02 (4), 1.01 (2), 1.01 (1) and each is even within 3 to 5 % (rms);
with nine lamps 1.03, 1.07, 1.00, 1.02 and 6 to 11 %. [I]

Sign. In both frames the red face has the colour and level of a painted face under the key light (sign red
1.05 and 1.03, letters 0.99, with no light of its own). The plate still carries a `sign` emitter (tubes behind
the face) as an option; its default weight is 0. [M; that it is not backlit is my reading]

Default emitter strengths (`DEFAULT_VALUES`): room.key 155.4, room.fill 144.1, led 4.0, level 8.3 (the lit 3 at 1.00),
sign 6.0 (default weight 0), label 2.16 (one strength for the four lamps, which are set against each other by
`LABEL_GAIN`: the letters of the four labels read 1.01, 1.01, 1.01 and 1.02 of frame 1, see Countdown unit, Label
light), indicator lamps 1.5. Indicator lamps are off in both frames; their lit look is a design choice. Their lit
colours are derived, not measured: one filament lamp (a black body at 2500 K) behind each glass, through a signal
glass of its colour (`pipeline/metrology/jewel.py`; the glasses are my choice). In the plate's colour space, on the
scale of the red lamp: red (1.0, 0.028, 0.0), green (0.215, 0.528, 0.048), blue (0.018, 0.079, 0.218), the lamp of
SECONDS, whose glass is browner, (1.514, 0.143, 0.0): the green a yellowish green and brighter than the red, the
blue deep and a quarter as bright, SECONDS an orange red. Colours in the plate's colour space: key (1.043, 0.969, 0.795), wash (0.929, 1.0, 0.737), long lamp
(0.942, 1.0, 0.707), dome (0.689, 0.92, 1.285). [M; I for the indicator lamps]

## Known differences (1 January 2027)

Where the model is known to differ from the two frames, in one place; the numbers stand in the sections named.
None of them was left out of this list because it is small.

Light
- Frame 2 is lit otherwise than frame 1 and the rig follows frame 1 (Light, first paragraph). Rendered from the
  camera of frame 2 the model is therefore brighter than the film on the face of the unit, on its bare lip (1.5 to
  4 times), on the label letters (1.24 to 1.30) and on the painted frames (1.3 to 1.6 in level, matched in their
  ratio to the black faces). The wall of frame 2 is neutral (six patches of the sheets: R/G 0.84 to 0.97, B/G
  1.00 to 1.04) where the model's keeps the blue-green of frame 1 (0.56 to 0.67 and 1.06 to 1.34); in frame 1
  the same patches agree within 0.05 in R/G and 0.08 in B/G (nine patches of the sheets). [M]
- The shadow of the unit on the wall is longer than in frame 1: a strip of wall under the unit, 0.5 to 0.65 P
  high on the left and 0.9 to 1.2 P on the right, is lit in the frame and dark in the model (Direction of the
  lamps). [M]
- The long lamp is a device: a rectangle with 162 fitted factors that carries what the painted frames and the sign
  mirror in frame 1. Its image is right from that camera only; from the front it is absent but for lines one pixel
  wide on rounded upper edges. Key and wash are kept out of the mirror images on the same members (The long
  lamp). [I]
- The darkest parts of frame 1 are not black (its 1 % point lies at 0.0018) and the model's are: what lies at
  the black floor of the film (label plates, dark window glass, the band above the labels, the bays under the
  sign) reads 0.45 to 0.79 (Blacks). [M]
- No lens blur, grain or flare in the product: the film's LED dots bloom and the model's are crisp; the dot
  profiles agree once the render is blurred like each frame (LEDs). [M; the choice is mine]
  What that leaves, measured on the merged render of frame 1 (1 January 2027): the red of the LEDs lies as a haze
  on the face round the windows in the film and much less in the model (face beside the windows R/G 0.89 to
  0.98 against 0.78 to 0.85; the strip under the windows 1.59 to 2.13 against 1.07 to 1.18; away from the
  digits, on the two lower panels, 0.94 and 1.02 against 0.90); the slots of the unlit wall read with six times
  the film's contrast (band-pass contrast of 1.2 to 6 px on the upper left sheet 16.6 % against 2.6 %; in the
  pool 31 against 22 and 25 against 23, the independent check's measure), which is the blur, the lifted blacks
  and, in the dark, the compression of the film frame [I for the share of each]; and the film has a bright
  soft glare in its upper right corner (sRGB 69 on average in 200 x 90 px, the model 11), a lamp or its flare
  outside the board.

Countdown unit
- Indicator lamps, unlit: the film's glint is a hook, a bright apex with a fainter, nearly level arm to its left
  and a brighter arm down the right side of the glass, on SECONDS an oval ring with a darker middle; the model
  shows one soft straight streak in a sheen. Both judges of the blind comparison below describe it so, and name
  the shape first among the differences (for one of them it is the main one) [I]. Above half its peak the film's
  glint is larger than the model's on the red lamp only (area 0.079 against 0.058; green and blue 0.049 and 0.043
  against 0.048 and 0.042, SECONDS 0.030 against 0.043); above 15 percent of its peak it is larger on all four
  (0.22, 0.21, 0.15 and 0.13 against 0.16, 0.14, 0.13 and 0.12): the arms are fainter than half the peak. The
  part above half the peak is 0.19 to 0.37 high, its tilt included, the model's 0.15 to 0.19, and the middle of
  the glass (median within 0.25 of the axis) has 1.05, 0.97, 0.83 and 0.65 of the face in frame 1, the model
  0.64, 0.81, 0.81 and 0.51. (The model's numbers of this paragraph are taken from renders at 768 samples of a
  piece of the frame with 40 pixels of margin round the lamps, under a glare of the width that the whole frame
  has; those of the glass that was tried from pieces without that margin under the narrower glare of the piece,
  which does not move a glint; the shift from the front from pictures at 192 samples.) The film's glints also lie
  otherwise than the model's. Measured on the face plane about the middle of the dark opening of each lamp, which
  is what the judges went by (the mean of two ways of taking the middle of the part above half the peak, which
  differ by up to 0.04 on the film's glints): in frame 1 the film's glints lie at (+0.13, -0.21), (+0.08, -0.25),
  (+0.10, -0.22) and (-0.09, -0.17) (right, down), the model's at (0.00, -0.17), (-0.01, -0.17), (-0.01, -0.16)
  and (-0.10, -0.15): on the DAYS lamps the film's lie 0.10 to 0.12 further right, 0.13 away in all, on SECONDS
  the two are 0.02 apart. Sideways that holds however the glint and the opening are taken. In height it does not:
  by the part above half the peak, the apex of the hook, the film's DAYS glints stand 0.04 to 0.08 higher than
  the model's; by the part above 15 percent of the peak 0.02 to 0.04 higher, and on SECONDS 0.03 lower; the
  middle of the film's opening, whose edge is soft, moves by 0.02 to 0.06 up and down with the level at which the
  edge is taken; and both judges saw the model's glints sit too high in the opening on all four lamps (one of
  them by 4 to 6 pixels of the eightfold enlargement, 0.04 to 0.06). The height in frame 1 is not decided. (About
  the middle between the two screws of a lamp the film's red glint lies only 0.04 from the model's: the film's
  red lamp has its opening 0.11 from that middle, to the lower left, its green and its blue lamp 0.04, the
  model's lamps 0.01 to 0.03.) In frame 2 the film's glints lie at (+0.05, -0.12), (-0.01, -0.16), (-0.03, -0.13)
  and (-0.11, -0.05), the model's at (-0.02, -0.21), (-0.02, -0.21), (0.00, -0.20) and (-0.07, -0.16), 0.12,
  0.05, 0.07 and 0.12 away: there the model's stand 0.05 to 0.11 too high, whatever share of the peak is taken.
  The glint of the model is the mirror image of the key, which stands 27 degrees up: in frame 1 it lies within
  0.01 of the key's mirror point on the DAYS lamps and 0.02 from it on SECONDS; in frame 2, which sees the lamps
  far from the side, 0.09 to 0.12 and 0.03 from it. A straight lamp fitted to the four glints of frame 1 (their
  places about the middle between the screws) through the mirror geometry of the dome (its place and its length
  free, the width of the gloss free up to 6 degrees, where the best fit ends) stands 33.9 degrees up as seen from
  the lamps (32.9 to 33.9 from the five best of six starting points, whatever distance and length they end at),
  and the long lamp that the sign and the frames mirror in the same frame (RIG) stands 33.9 degrees up from there
  as well; with the width free up to 15 degrees the two best fits stand 30.9 and 32.3 degrees up. Carried into
  frame 2, the fitted lamp misses the film's glints by 0.18 to 0.26 (0.01 to 0.06 in frame 1), about 0.1 too high
  and 0.1 to 0.2 too far right; no lamp was fitted to both frames at once. So the lamp that frame 1 asks for is
  not the one that frame 2 shows on this dome [I]. A glass whose gloss is turned so that in frame 1 its glint
  lies at the mirror point of the long lamp was tried (the normal of the gloss turned by the difference of the
  two half vectors; the picture stays linear). In frame 1 its glints lie at (+0.05, -0.22), (+0.04, -0.22),
  (+0.03, -0.21) and (-0.07, -0.21): 0.07, 0.05 and 0.07 from the film's on the DAYS lamps instead of 0.13, and
  0.04 instead of 0.02 on SECONDS. The two judges of the blind comparison of frame 1, enlarged eight times, each
  found it nearer the film on the green and the blue lamp and further on SECONDS; on the red lamp one found it
  nearer, as the weakest of the four calls, and one could not decide; one added that in height the present glass
  is the nearer on all four. In frame 2, which no judge saw, its glints lie 0.16, 0.10, 0.13 and 0.18 from the
  film's instead of 0.12, 0.05, 0.07 and 0.12: it lifts the glint where the model's stood too high already. From
  the front it moves the glint 0.04 to 0.06 up and 0.03 to 0.04 to the right, about one pixel of the 2k plate. It
  was not taken over: what it gains in frame 1 it loses in frame 2. The long axis of the part above half the peak
  falls to the right by 32, 26 and 24 degrees on the film's DAYS lamps and rises by 21 on SECONDS; the model's
  falls by 5, 8 and 2 and rises by 11. The fitted lamp gives 14, 13 and 11 with 9 on SECONDS, a little under half
  of what the film shows (16 to 20 with a gloss up to 15 degrees wide), and 4 to 6 degrees towards the middle of
  the unit from the front. Along and across that axis the film's glint measures 0.45 by 0.30, 0.39 by 0.15, 0.38
  by 0.14 and 0.32 by 0.11, the model's 0.38 by 0.17, 0.34 by 0.16, 0.33 by 0.13 and 0.30 by 0.16: the red lamp's
  is a broad patch, those of the green and the blue lamp are as thin as the model's within 0.02, that of SECONDS
  is thinner. From the front (the 2k plate) the model's streak is level on the DAYS lamps, within half a degree,
  and rises to the right by 2 degrees on SECONDS; it stands 0.16 to 0.17 above the middle of the lamp and
  measures 0.29 to 0.33 by 0.08 to 0.13. Above the glint the film's glass is brighter and warmer: the upper half
  of the glass without its brightest 15 percent reads (0.0106, 0.0063, 0.0055), (0.0076, 0.0094, 0.0057),
  (0.0077, 0.0078, 0.0128) and (0.0094, 0.0064, 0.0068), the model's (0.0091, 0.0055, 0.0054), (0.0051, 0.0081,
  0.0060), (0.0063, 0.0066, 0.0146) and (0.0071, 0.0051, 0.0063): 0.0015 to 0.0024 more red and 0.0008 to 0.0013
  more green on every lamp, whatever the colour of its glass, a warm skirt round the glint of one kind with the
  red haze round the LEDs [I], which the model leaves out. The upper crescent of the opening, in the model the
  shaded wall of the well in the colour of the body, is less coloured in the film on the green, the blue and the
  SECONDS lamp ((max - min) / max of its median colour 0.14, 0.38 and 0.14 against 0.44, 0.69 and 0.26; on the
  blue lamp (0.0065, 0.0060, 0.0097) against (0.0040, 0.0052, 0.0130)) and more on the red (0.36 against 0.21);
  from the front that wall covers less than a tenth of a pixel of the 2k plate [I: by the geometry]. Between 0.85
  and 1.0 from the axis the red and the green lamp have 1.31 and 1.17 of the frame, between 0.7 and 0.85 the DAYS
  lamps 0.81 to 0.91: the frame's edge is softer and its red disc larger. The mean colour within 1.0 of the axis
  lies 4.0, 3.5, 1.5 and 3.1 sRGB from the frame's. Below the glint the glass is 2 to 10 percent lighter than the
  frame's in every channel (mean of the middle half of its values): the bodies were fitted under the narrower
  glare of a piece of the frame, under which the same renders lie within 0.0002 of the frame's. In frame 2 the
  glass of the DAYS lamps has 0.48 to 0.54 of the face where the film has 1.18 to 1.27 (its face is a third as
  bright there as the model's), the glass of SECONDS 0.47 against 0.37, and the glint is 1.3 to 2.6 times as
  bright as the film's. From the front no frame shows the lamps: there the lower half of each glass is as dark
  and as saturated as frame 1 shows it (2k plate, glass below the middle without its brightest 15 percent: 0.95,
  0.99, 0.95 and 1.04 of the frame's in the lamp's own channel, (max - min) / max 0.54, 0.35, 0.54, 0.46 against
  0.55, 0.35, 0.51, 0.44), and what the real glass mirrors of the room below the eye line is not known [I]. Lit,
  no frame shows them either; the blue lamp adds 1.7 percent to the face next to it, and 2.8 percent in the
  picture, where the glare of the display transform lies round its glass (Indicator lamps). [M]
- Label lettering: the shapes of C, E, A, Y, H, S and R are the font's, fitted in width, stroke and bar only; the
  M is drawn (Label text). [M]
- The pale left end of the lip stands out more from the front than in either frame; the left end strip has its
  pale lower end in frame 1 only (Bottom lip, End strips). [M]
- The quarter unit of face between a rail and the left end of an access panel is lit face (0.024) where the frame
  has it as dark as the rail's paint (0.019) (HOURS / MINUTES lower panel). [M]
- Wear of the bare metal is the film's in extent, level and scale, not mark for mark (Module cells, Top strip,
  Bottom lip). [M]
- The underside of the unit, which only frame 1 sees: under the lip the film has a lit band (sRGB 22 to 31 over
  about 7 px) and a second thin line about 12 px lower (20 to 24), the model an even 12 to 14 (the independent
  check's measure on the merged render). Light from below, which the rig does not have; nothing of it shows
  from the front. [M]

DEFCON sign
- Frame of the sign: no one paint gives its four members (left member 1.24 to 1.47 of frame 1 and 1.59 of frame
  2, in frame 2 the top one 0.77 and the bottom one 1.41) (Outer frame). [M]
- Red field: blotches in the film's layout and size, not blotch for blotch, and growing with the paling to the
  right where the film's are alike at both ends; frame 2 has the whole face paler and darker than the model
  (Red field, Dust on the face). [M]
- Letters: by the edges of R - G the model's are 4.58 high against the film's 4.44 and 4.37, which takes the
  red below them (0.33 and 0.40 against 0.49 and 0.47); by the edges of G the heights agree within 0.3 % in
  frame 1 and 3.8 % in frame 2. An upright bold grotesque stands in for the face (Face). [M]

Number panels
- Panel 2 is lighter in the film than the other four, face and numeral (black face 0.77); left out of the light.
  [M]
- Unlit numerals: the film shows two thin bright lines on them and the model none (numeral 5: 0.85 in the brightest
  tenth); the black faces of panels 3 and 2 read 0.0154 and 0.0155 in frame 1 against 0.0107 to 0.0123 on the
  others, the model 0.011 to 0.012 on all five (The long lamp). [M]
- Joints between the panel frames: the dark line of a joint reads 0.015 and 0.012 in frame 1 where the film has
  0.024 and 0.020, and 0.004 in frame 2 where the film has 0.008 and 0.007. The bottom member of panel 3, which
  its lit numeral lights, is not fitted. In frame 2 the film's frames grow lighter to the right and the model's
  are level (Number panels, The long lamp). [M]
- Places: in frame 1 the film's uprights lie up to 0.56 P from the model's and the bottom members 0.46 P lower;
  in frame 2 the sign, the open frame and the tops of the panels lie 0.3 to 0.45 P higher and the bottoms of the
  panels 0.7 P higher. The row of panels is 67.75 P long by frame 1 and 66.1 P by frame 2; the model has 66.7.
  Within what the cameras allow (Reference cameras). [M]

Wall and mounting
- Rims: the two rims of the middle channel differ in level over 6 to 12 P in the film and read alike in the model
  (1.17 and 0.83 in the table); the second row right of X 84 is darker in the frame (0.64 to 0.92). [M]
- Lower left of frame 1: the rectified frame bends there by up to 1.15 P, which takes two patches off their
  parts (`rims low L` 0.43, `wall L 44-54` 1.22). [M]
- Tubes: the lit streak is wider than the film's (7.9 against 6.7 and 6.6 against 6.0 px in frame 1); the first
  half unit under the unit is in shadow (0.45 to 0.57) where the frame has it lit; in frame 2 the light comes from
  nearer its camera (Tubes). [M]
- Channel between the rims: the model's lit strip is as bright left of the unit as right of it (sRGB 17, 25,
  25) where frame 1 has 14, 22, 24 and 18, 27, 28, and it is 4 px high where the frame's is 2 to 3 (Band between
  the rims). [M]
- Bolt heads: the shadow under a head is darker than the film's (level 11 to 18 against 27 to 34 in frame 1); that
  the top is glossier than its plate is inferred. [M, I]
- Sheets: the pressed relief around the clusters is there, with depth and shape by choice; the finer half of the
  contrast in the pool is sheen on a relief that the model has only in part (The surface of the sheets). [M, I]
- Not in the model: the flag and its pole at the lower left of frame 1, and whatever stands beside the wall. [M]

Product view
- No frame shows the board from the front: the product view is a reconstruction from two oblique views, and what
  lies far from the LED rows carries 1 to 3 % uncertainty in place (Verified facts). [I]

## Reference cameras (pixels, image 2000 x 1054, principal point at the centre)

    frame 1: f = 3693 (weakly determined), centre (41.0, 182.7, -213.4) P
    frame 2: f = 1739,                      centre (101.0, 34.9, -80.1) P

Rotation vectors and translations are in `ref/work/cameras.json` (local). Both are pinhole fits to the lit LED
dots alone (131 dots, rms 1.61 px; 113 dots, rms 1.79 px), with the principal point held at the centre. The fit
counts pixels from the centre of the first one and holds the principal point at (1000, 527); the middle of a
picture 2000 x 1054 lies at (999.5, 526.5) by that count, so the camera of a render is shifted by half a pixel
(`add_camera`, since 1 January 2027: a crop of frame 1 moved by +0.50 and +0.54 px). Before that every render of
a reference frame lay half a pixel up and to the left of the film, 0.03 to 0.07 P, which the comparisons of thin
parts made before that day carry.

How well they are known. The dots lie in one plane and cover a small part of the picture, so they fix the view
of the LED plane and little else:

- Frame 1: the focal length is nearly free. The residual of the dots is 1.613 px at the fitted value, 1.631 at
  0.85 times it, 1.630 at 1.2 times, 1.709 at 0.7 times and 1.773 at twice. Frame 2 is tighter: 1.790 at the
  fitted value, 2.04 at 0.9 and at 1.1 times. [M]
- An independent check with the two tubes, which are straight and parallel: rectified with the fitted cameras
  their distance grows downwards by 0.023 per P in frame 1 and shrinks by 0.014 per P in frame 2. Parallel
  tubes need a focal length of 0.84 (frame 1) and 1.12 (frame 2) times the fitted one, or 0.80 for frame 1 with
  frame 2 unchanged and the tubes leaning 1.1 degrees. Either way the true focal length of frame 1 is about
  0.8 to 0.84 of the fitted value. [M]
- What that moves: with 0.84 times the focal length, readings in frame 1 shift by up to 0.17 P on the unit,
  0.2 P on the sign, 0.5 P at the bottom of the number panels and 0.6 P at the ends of their row, and by up to
  0.9 P at the edge of the wall. The row of number panels measures 67.75 P in frame 1 and 66.1 P in frame 2
  with the fitted cameras, 67.2 and 66.4 with the corrected focal lengths; the model has 66.7. [M]
- Consequence: cameras and layout are kept. A difference of less than about 0.6 P between a part and frame 1,
  away from the LED rows, is within what the camera allows and is not treated as an error of the model; sizes
  measured inside one part are not affected. [I]

## Product view

Fixed front view, centred on (32.95, 14.65), plate 120 x 75 P, perspective camera 200 P in front.
Safe area = board bounding box plus 3 P.
