"""Blender scene of the DEFCON board (bpy 5.x, Cycles).

Board coordinates (see docs/SPEC.md): unit = one LED pitch P, X right, Y down, Z into the wall, origin at the
centre of the top-left LED of the first digit, LED tips at Z = 0.
Blender world: X = X_board, Y = Z_board, Z = -Y_board, in metres with P = 0.02 m.
The working colour space is linear Rec.2020, so every colour given to Blender is a Rec.2020 triple; `c709`
converts values chosen in linear Rec.709.

build_scene(active=..., values=...) builds everything from an empty file. Each independently driven emitter has
its own light group (emitter id with dots replaced by underscores). Emitters not in `active` are built with
zero strength so that they cost no samples.
"""
import math
import warnings

import bpy  # noqa: I001  (bpy must be imported before bmesh)
import bmesh
import numpy as np
from mathutils import Matrix, Vector
from mathutils.geometry import delaunay_2d_cdt

from ..common import layout as L
from . import glyphs

S = 0.02                                   # metres per LED pitch
M709_2020 = np.array([[0.6274, 0.3293, 0.0433], [0.0691, 0.9195, 0.0114], [0.0164, 0.0880, 0.8956]])

# ----------------------------------------------------------------------------------------------- layout
Z_FRONT = -0.50          # rails / trim front
Z_SKIN = -0.42           # painted front skin
SKIN_T = 0.12
Z_GLASS = -0.26
Z_FACE = 0.31            # digit module face; LED domes (r = 0.31) reach Z = 0
Z_CAV = 1.20             # cavity back
Z_BODY = 2.50            # unit back
LED_R = 0.31
RAIL_X = [13.97, 32.94, 51.88]
RAIL_W = 0.70
TRIM_W = 0.60
CELLS = [(L.UNIT_X0 + TRIM_W, RAIL_X[0] - RAIL_W / 2), (RAIL_X[0] + RAIL_W / 2, RAIL_X[1] - RAIL_W / 2),
         (RAIL_X[1] + RAIL_W / 2, RAIL_X[2] - RAIL_W / 2), (RAIL_X[2] + RAIL_W / 2, L.UNIT_X1 - TRIM_W)]
CELL_NAMES = ["days", "hours", "minutes", "seconds"]
# Heights on the face of the unit are read from both reference frames rectified onto the face plane (Z_SKIN).
# The two frames agree there within 0.1; read in the LED plane instead, frame 1 puts everything 0.37 too high.
WIN_W, WIN_Y0, WIN_Y1 = 13.7, -1.03, 7.27
LABEL_W, LABEL_Y0, LABEL_Y1 = 17.1, -6.03, -1.73
LABEL_BOX_Z = 2.3        # back of the light box behind every label
# Brightness of the four lamps relative to each other. Frame 1, mean over the ink of the letters of the four
# labels (display-linear): 0.208, 0.215, 0.198 and 0.177; with these gains the model reads 1.01, 1.01, 1.01 and
# 1.02 of that.
LABEL_GAIN = (0.86, 0.98, 1.015, 0.93)
# Tubular lamp behind a label: radius, Z of its axis, and how far the axis lies below the middle of the label.
# Along an upright stroke the film's letters brighten from 0.67 of their brightest at the top to 1.00 at nine
# tenths of the height and 0.91 at the foot (19 strokes; the same in both frames and on all four labels; top
# third over bottom third 0.77). A lamp at mid height gives 0.79 at the top and 0.80 at the foot (0.97), one
# that lies 1.2 lower 0.59 and 0.87 (0.70), this one 0.63 and 0.85 (0.76). By thirds of their height the letters
# are then within 6 % of frame 1 on all four labels; with the lamp at mid height the top third read 1.08 to 1.18
# of the film and the bottom third 0.88 to 0.95.
LABEL_LAMP = (0.22, 1.9, 0.8)
# Ends of the four lamps from the middle of their bars. The HOURS lamp ends short on the right: in frame 1 that
# flank of the bar is at 0.82 of what a centred lamp gives (3.5 and 4.9 units right of the middle). The MINUTES
# lamp reaches 1 further right: with a centred lamp that flank of its bar reads 0.70 and 0.74 of frame 1 (5.4
# and 6.8 units right of the middle) where the left flank reads 0.94 to 1.04.
LABEL_LAMP_X = ((-5.0, 5.0), (-5.0, 4.0), (-5.0, 6.0), (-5.0, 5.0))
# How the letters of each label tint the light that passes, on top of label_trans (linear Rec.709). Frame 1,
# letters in the middle of the bars: R/G 1.17, 1.10, 1.05 and 1.09, B/G 0.59, 0.61, 0.66 and 0.59.
LABEL_TINT = ((1.11, 1.0, 0.87), (1.05, 1.0, 0.92), (1.0, 1.0, 1.0), (1.06, 1.0, 0.86))
TOP_STRIP_Y1 = -7.35     # lower edge of the strip along the top of the unit
# Strip along the top: the dark paint is left above this height (X, Y), below it the strip is bare. Both frames
# show the strip bare over its whole height from the left end to X 21 and from X 32 to 52 (band of light 0.56 to
# 0.70 high by cells of 2 along X), as a line 0.22 to 0.35 high from X 22 to 32 and 0.33 to 0.45 high from X 52
# to 64, which goes on 0.2 high to X 66 and ends there.
TOP_STRIP_PAINT = [(21.0, -8.25), (22.2, -7.61), (31.6, -7.61), (32.4, -8.25), (51.6, -8.25), (52.4, -7.78),
                   (63.4, -7.78), (64.4, -7.56), (66.0, -7.56), (66.8, -7.15)]
# Tone of its metal along X, from the peak of the band in frame 1 by cells of 2 (0.009 and 0.011 at the left end,
# 0.019 to 0.023 from X 6 to 18, 0.012 to 0.015 at X 18 to 22, 0.018 to 0.026 from X 32 to 42, 0.014 to 0.017
# at X 44 to 48, 0.022 to 0.025 from X 48 to 62, 0.012 at X 64 to 66), and across the strip, which is a fifth
# darker at its upper edge than at the lower one in frame 1 (a quarter in the picture, of which the key, which
# falls towards the top edge, gives a third). Under the key of KEY_RUN the strip is as light a metal as the
# strips between the modules. One knot for each cell of 2: the mean of the frame's band (its centre +-0.15)
# over what the render gave in that cell, in two passes. A curve with a knot every 2 to 10 units left the model
# at 0.75 to 0.87 of the frame from X 58 to 64, at 0.75 and 0.84 at X 14 and 40 and at 0.65 to 0.73 on the line
# over HOURS at X 26 to 28. Two cells are not followed. At X 2 the frame's band is as dark as paint (0.007 to
# 0.008), which bare metal under the key does not reach whatever its tone (0.009 to 0.010, its sheen). The
# cell at X 32 holds the upper end of a strip between the modules, which frame 1 has 0.13 further right than
# its camera puts the model's: there and at X 34 the knots are fitted beside that strip.
TOP_STRIP_TONE = [(-4, 0.36), (-2, 0.39), (0, 0.41), (2, 0.36), (4, 0.60), (6, 0.77), (8, 0.91), (10, 1.02),
                  (12, 0.79), (14, 1.25), (16, 1.10), (18, 0.69), (20, 1.00), (22, 0.76), (24, 0.54), (26, 1.18),
                  (28, 1.18), (30, 0.51), (32, 0.45), (34, 1.04), (36, 1.37), (38, 0.78), (40, 1.20), (42, 0.95),
                  (44, 0.68), (46, 0.75), (48, 0.84), (50, 0.79), (52, 0.69), (54, 1.37), (56, 1.24), (58, 1.50),
                  (60, 1.14), (62, 1.25), (64, 1.03), (66, 0.39)]
TOP_STRIP_RISE = [(-8.0, 0.78), (-7.45, 1.0)]
LIP_Y0 = 9.7             # upper edge of the lip along the bottom; its lower edge is the outer box
LIP_PAINT = (14.0, 53.8)     # lip: painted between these X, bare under DAYS and under SECONDS (ragged ends)
# Tone of the lip's metal along X: what the band reads in frame 1 over what the metal gives under the light of
# the scene, by stations of 2 (of 1 from X 0 to 4, where the frame's band falls from 0.061 to 0.044 at X 1 and
# is back at 0.066 at X 4; by quarter units at the left end). The sRGB level of the frame's band at the peak
# across it is 79, 72, 68, 63, 72, 67, 63, 67 and 69 under DAYS (X -4 to 12) and 67, 82, 83, 88, 90, 85, 83, 81
# and 72 under SECONDS (X 54 to 70). With one tone for each end the model read 0.88, 0.77 and 0.80 of that at
# X -4 to 0 and 1.07 to 1.15 from X 6 to 12, and 1.03 to 1.09 from X 54 to 58 but 0.82 to 0.88 from X 62 to 68:
# the key thins out towards both ends of the unit, and the frame's band does not. Its left end is the brightest
# part of the band under DAYS in both frames (frame 1: 0.095 to 0.101 from X -4.25 to -3.5 against 0.057 on
# average; frame 2: 0.012 to 0.015 against 0.009) under a key at half its level, so the metal there is as pale
# as the lower tip of the end strip beside it (0.31 linear against 0.29 to 0.32). Where the frames disagree the
# tone lies between them: frame 1 has the band 0.048 at X 8 between 0.056 and 0.055 on either side and 0.065 at
# X -2, frame 2 has it level from X 4 to 12 (0.0093 to 0.0099) and at its mean at X -2.
LIP_TONE = [(-4.2, 2.3), (-3.6, 2.3), (-3.3, 1.40), (-2.8, 1.40), (-2.4, 0.93), (-2.0, 0.93), (0.0, 0.85), (1.0, 0.56),
            (2.0, 0.47), (3.0, 0.42), (4.0, 0.60), (6.0, 0.46), (8.0, 0.325), (10.0, 0.48), (12.0, 0.51), (14.0, 0.54),
            (53.8, 0.92),
            (54.3, 0.92), (56.0, 1.27), (58.0, 1.13), (60.0, 1.14), (62.0, 1.20), (64.0, 1.17), (66.0, 1.15),
            (68.0, 1.32), (70.0, 1.16)]
RAIL_PAINT = (5.0, 5.7, 4.4)     # strips between the modules: bare above this height, painted below (frame 1)
# Tone of each of these strips in its dirty upper part and in its clean lower part (see RAIL_DIRT), on top of the
# curve along Y that the three share. The three read alike in frame 1: 0.064, 0.062 and 0.065 on average from
# Y 0 to 4, and 0.034, 0.036 and 0.034 from Y -7 to -3. The second and the third have paint left along one side
# of their upper part; with the tone of the lower part they read 0.67 and 0.75 of the frame there, so their
# metal is lighter there by that much.
RAIL_TONE = ((0.97, 0.98), (1.45, 0.875), (1.45, 1.02))
# Wear of the bare strips. Read along a strip, the frame's band is uneven by 2.3 to 3.7 % of its level between
# quarter and half units, by 3.9 to 6.5 % between half units and units and by 5.7 to 7.3 % between one unit and
# two (the three strips between the modules in frame 1; rms of the differences between running means of the
# logarithm): its marks are mostly large, where an even speckle gives 2.4 to 2.7 %, 2.6 to 3.5 % and 2.3 to
# 3.2 %. The wear is therefore soft blotches of about a unit (BARE_BLOT), dark chips of about 0.15 (BARE_CHIP)
# and remains of paint some 0.1 wide and a unit or two long that run along the upright strips (BARE_STREAK),
# under a speckle. The three numbers are scales of texture per metre; the sizes of chips and remains are by eye.
BARE_BLOT, BARE_CHIP, BARE_STREAK = 50.0, 120.0, 180.0
# Where the frames' strips are dirty (1) and where clean (0), from the unevenness of the band in windows of 2
# units (rms of the level by quarter units against that by units), which both frames show alike. Lip under
# DAYS: 9 to 13 % at X 8 to 12.5, 9 to 11 % around X 1.5 (a dark patch), 4.5 to 6.5 % between; left of X -2 the
# 12 to 15 % are the step up to the left end, which is brighter (0.095 to 0.101 at X -4.25 to -3.5 against 0.063
# to 0.070 at X -3.5 to -2.75) and level in itself. Under SECONDS 7 to 11 % from the paint's end to X 59, 2 to
# 3.5 % from X 60 to 65 and beyond 68, 5 to 6 % at X 66 to 67.
LIP_DIRT = [(-2.4, 0.5), (-1.2, 0.3), (0.2, 0.3), (1.0, 0.8), (2.2, 0.8), (3.2, 0.3), (7.2, 0.3), (8.6, 1.0),
            (53.8, 1.0), (58.2, 0.9), (60.0, 0.1), (65.2, 0.1), (66.2, 0.45), (67.0, 0.45), (68.0, 0.1)]
# Strips between the modules: 8 to 15 % from the top down to Y -3 (the second strip to Y -5, the third to -2),
# 2 to 6 % below. RAIL_DIRTY is the share of this dirt on each strip: with all of it the second strip, whose
# dirty run is the shortest, came out more uneven than the frame has it (4.3, 6.0 and 7.7 % at the three scales
# against 2.3, 3.9 and 5.7 %) and the third too coarse (10.9 % against 7.3 %).
RAIL_DIRT = [(-3.6, 1.0), (-1.6, 0.2)]
RAIL_DIRTY = (1.0, 0.4, 0.8)
# Strip along the top: 9 to 12 % at X 0 to 3 and at X 37 to 38, 6 to 10 % at X 19 to 21 and 48 to 51, 3 to 6 %
# from X 5 to 13 and from 39 to 47 in frame 1 (0.5 to 4 % in frame 2).
TOP_DIRT = [(-1.2, 0.3), (0.0, 1.0), (3.2, 1.0), (5.0, 0.2), (18.4, 0.2), (19.4, 0.8), (21.0, 0.8), (22.0, 0.5),
            (35.6, 0.5), (36.8, 1.0), (38.4, 1.0), (39.4, 0.2), (47.4, 0.2), (48.8, 0.8), (51.0, 0.8), (52.0, 0.5)]
# Paint left on along one side of two of the strips between the modules (x0, y0, x1, y1, share of the wander
# of the paint's ends). Both frames show the bare metal of the second strip only 0.39 to 0.45 wide from Y -5.5
# to -2.5 (its left 0.3 is painted) and that of the third only 0.34 to 0.41 wide from Y -6.5 to -3.5 (its right
# quarter is painted), where the strips are 0.59 to 0.70 wide elsewhere; the first strip is bare over its width.
# The ends of these remains are oblique.
RAIL_SIDE_PAINT = [(32.0, [(32.59, -6.6), (32.87, -5.8)], 32.87, [(32.59, -1.8), (32.87, -2.6)], 0.3),
                   (51.98, [(51.98, -6.4), (52.23, -6.8)], 53.0, [(51.98, -3.6), (52.23, -2.6)], 0.3)]
# The paint of the face reaches down over the upper edge of the lip: under DAYS the bare band is 0.60 high on
# average against 0.70 of sheet, and its upper edge wavers by 0.10 (rms by steps of one unit, frame 1) and lies
# 0.25 to 0.3 lower from X -0.5 to 0.5; under SECONDS the band is 0.63 high and its edge wavers by 0.045.
LIP_EDGE_PAINT = [(None, None, LIP_PAINT[0], [(-1.0, LIP_Y0 + 0.05), (-0.4, LIP_Y0 + 0.28), (0.5, LIP_Y0 + 0.28),
                                              (1.1, LIP_Y0 + 0.05)], 0.3),
                  (LIP_PAINT[1], None, None, LIP_Y0 + 0.04, 0.12)]
TRIM_L_PAINT = (-3.2, 6.9)   # left end strip: painted between these heights, bare above and below (ragged ends)
# Right end strip: dark paint above, bare below. The paint ends in a taper that both frames show alike: the
# bare metal begins as a faint tip in the middle of the strip at Y -3.5, is 0.2 wide at -3 and reaches the inner
# edge at -2.6; along the outer edge the paint stays on, 0.2 wide at Y -2.5 and 0.1 at -2, down to -1.6. Heights
# of the end of the paint on the inner edge, in the middle and on the outer edge.
TRIM_R_PAINT = (-2.5, -3.2, -1.6)
# Access panel under the HOURS and MINUTES windows: a raised plate that stands on the lip and ends ACCESS_DX from
# the strips beside it (frame 1: X 14.65 to 32.3 and 33.5 to 51.4, centred between the strips).
# ACCESS_T is how far it stands off the face. Its lower and right sides are in shade, and both frames show them
# as dark lines whose weight goes with the obliquity of the view: along the lower edge 0.26 units of black in
# frame 1 and 0.13 in frame 2, along the right edge 0.09 in frame 1 and 0.23 to 0.26 in frame 2; a plate of
# 0.3 gives 0.21, 0.13, 0.07 and 0.26.
ACCESS_Y0, ACCESS_Y1 = 7.7, LIP_Y0
ACCESS_DX = 0.25
ACCESS_T = 0.26
MOD_X0, MOD_X1, MOD_Y0, MOD_Y1 = -0.67, 3.67, -0.5, 6.5       # face of a digit module around its LEDs
# Indicator lamps, unlit in both frames: a dark coloured body in a well, under a dome of clear glass, in a flat
# black ring. Every lamp is measured about the middle between its two screws (SECONDS, which has none, about
# the middle of its opening), on the plane of the face, in linear values x 1000.
# Ring: frame 1 (13 pixels per unit across and 10.5 up, from 40 degrees below) shows a dark disc. Its edge is a
# circle of radius 0.91, 0.88 and 0.86 (red, green, blue) in frame 1 and 0.88, 0.89 and 0.90 in frame 2 (from
# 50 degrees to the right); on SECONDS 0.84 and 0.78. The measure gives 0.89 for the ring of 0.86 built here
# and 0.82 for the one of 0.80 on SECONDS (LAMP_SIZE: that lamp is smaller in every radius). The green and the
# blue disc are centred between their screws within 0.04; the red one lies 0.09 left of that middle and 0.07
# below it, the one of SECONDS 0.14 right of its nominal place. In frame 2 the three of DAYS lie within 0.05 of
# the middle between their screws from left to right, so the edge stands no more than 0.05 off the face.
# Glass: coloured out to about 0.6. The saturation of its colour, (max - min) / max over rings of 0.05 about
# the middle of the coloured area, falls to half its value in the middle at 0.63, 0.53, 0.58 to 0.68 and 0.48
# in frame 1 (0.70, 0.61, 0.69 and 0.58 of the opening's radius) and at 0.48, 0.68 to 0.73, 0.73 to 0.78 and
# 0.58 in frame 2 (0.55, 0.77, 0.88 and 0.76); built here 0.58, 0.63, 0.63 and 0.53 in both frames (0.66,
# 0.72, 0.72 and 0.65). The coloured area lies off the middle of the opening towards the camera in both frames
# (0.05 to 0.20 below it in frame 1, 0.11 to 0.19 right of it in frame 2), so the colour lies deeper than the
# ring: it is the bottom and the wall of a well of radius 0.58, 0.15 under the front of the ring.
# Body: one dark colour all over, no lighter middle. Below the glint the glass of frame 1 reads (11.0, 5.6,
# 4.8), (6.0, 9.1, 5.6), (7.0, 6.5, 16.0) and (11.0, 6.0, 6.0) (median of the lower half of the glass; the
# face 17.7 to 23.4), and the mean of the middle half of its values, which is finer than a median of 8-bit
# values, (10.9, 5.4, 4.9), (6.0, 9.0, 5.9), (7.0, 6.8, 15.4) and (11.4, 6.2, 6.4); the colours in build_scene
# are fitted to that mean within 2.4 percent in every channel. The wall is LAMP_WELL[2] times as light:
# the camera of frame 1 sees it in the shade at the top of the opening, where the film reads 5.6 to 6.4 and
# the model 4.6 to 5.0 (1.9 with a black wall).
# The model's numbers in this comment and in the one at the lamps in build_scene are those of the fit: renders
# at 192 samples of a piece of the frame, under a glare as wide as that piece makes it. Under the glare of the
# whole frame, at 768 samples, the glass below the glint is 2 to 10 percent lighter than the film's, the top
# of the opening reads 5.1 to 5.9, the peaks 38, 64, 90 and 61 and the middle of the glass 12.1, 17.7, 18.7
# and 11.6 (0.64, 0.81, 0.81 and 0.51 of the face; in frame 2 0.48, 0.54, 0.53 and 0.47): docs/SPEC.md, row
# "Indicator lamps", gives the model by those renders.
# Dome: in frame 1 the glint stands 0.13 to 0.21 above the line of the two screws, which are on the face, and a
# point h above the face is drawn 0.82 h higher in that frame: the glass mirrors 0.2 to 0.3 above the face. So
# the glass is a clear dome that rises 0.28 from the ring over a foot of radius 0.62 (part of a sphere of
# radius 0.83, its top 0.31 above the face).
# Gloss: the dome mirrors the key as a glint, and on its crown only: lower down a gloss would mirror the fill of
# this scene, which stands for a room that the film's glass does not show. The film's glint is a patch wider
# than high with a bright line in it: above half its peak 0.46 by 0.37, 0.35 by 0.29, 0.35 by 0.27 and 0.31 by
# 0.19 in frame 1 (peaks 38, 63, 97 and 67), 0.23 to 0.31 by 0.08 to 0.15 in frame 2. The key of this scene is
# a round lamp, so the gloss has two lobes that spread further sideways than up and down: a streak (slope 0.24
# sideways, 0.03 up and down) and a sheen round it (0.28 and 0.14). The sheen has a strength of its own on
# every lamp (build_scene), because the film's patch is broad and dim on the red lamp and narrow and bright on
# the blue. Frame 1 at 192 samples: peaks 37, 66, 89 and 67, above half the peak 0.40 by 0.21, 0.40 by 0.19,
# 0.35 by 0.17 and 0.31 by 0.17, 0.13 to 0.16 above the screws' line (film 0.13 to 0.21).
LAMP_RING = (0.86, 0.03)                  # black ring: outer radius, thickness
LAMP_SIZE = {"seconds.red": 0.93}         # radii of a lamp (ring, well, glass) relative to the DAYS lamps
LAMP_LENS = (0.62, 0.28)                  # glass: radius of its foot on the ring, rise of the dome above it
LAMP_WELL = (0.58, 0.15, 3.0)             # coloured body: radius, depth under the ring's front, tone of its wall
# LAMP_GLOSS: streak and sheen, each with the roughness of the gloss and how many times as far it spreads
# sideways (and as much less up and down); the gloss is full up to the first tilt of the dome (degrees) and
# ends at the second.
LAMP_GLOSS = ((0.291, 2.83), (0.45, 1.4), 22.0, 36.0)
# The gloss mirrors nothing that lies below the horizontal: it is full where the mirror direction of the view
# points level or upward and gone where it points more than the second angle (degrees) down. Below the
# horizontal the fill of this scene is the glow of the lower room (DOME_EL), and a glass that mirrored it had,
# seen from the front, a blue-grey veil on its lower half: the fill's share there was 1.2 to 1.7 times that of
# frame 1, whose camera looks up from below and finds the dim upper room in the same part of the glass. No
# frame shows such a veil: in frame 2 the lower half of each glass mirrors the lower room to the left and is as
# saturated as in frame 1 ((max - min) / max of its mean colour 0.43, 0.41, 0.48, 0.60 against 0.55, 0.35,
# 0.51, 0.44). From the front the lower half now has 0.56, 0.37, 0.56, 0.48 (with the veil 0.42, 0.41, 0.62,
# 0.41). The key, which the glint and its sheen mirror, stands 27 degrees up for every view.
LAMP_GLOSS_LOW = (0.0, 12.0)
# A lit indicator lamp (off in both frames, so its look is a choice), relative to the lamp's strength. Filament:
# its height above the face, the width of the cone in which a point of the glass passes its light on (1 - cos),
# its brightness. Glow of the glass around it: at the rim, added towards the middle. (The lit colours are
# those of a tinted signal glass, see the four glasses in build_scene; unlit, the colour is that of the body.)
LAMP_FILAMENT = (0.14, 0.30, 3.0)
LAMP_GLOW = (0.06, 0.45)
# Towards the face the flank of the glass passes on LAMP_SPILL[0] times the filament's light. The lit glass is a
# surface that shines, no brighter from the side than from the front, and so flat a glass alone leaves the face
# dark. With 4.5 times the light and strength 1.5 the face 0.9 to 1.2 from the axis gains 1.40, 1.78, 0.35 and
# 2.95 of 1000 in luminance (red, green, blue, SECONDS; unlit 16.4 to 23.8, so 8.6, 9.5, 1.7 and 12.4 percent)
# and the ring 11.3, 12.6, 1.9 and 4.7 (unlit 6.7 to 9.8): the 2k plate seen from the front, the picture without
# the glare of the display transform (with it, as the page shows it, the face gains 14.1, 15.8, 2.8 and 18.2
# percent; an earlier measure at 192 samples with 3 times the light gave 6, 7, 1.0 and 7.5 percent without
# glare). The blue lamp is a quarter as bright as the red and its light lies in the channel that counts least:
# the face gains 1.3 of 1000 in blue.
# LAMP_SPILL[1]: the glass is back at its own brightness where a ray leaves it with this cosine to the board
# normal (17 degrees above the face), which is flatter than any view of the board.
LAMP_SPILL = (4.5, 0.30)
NAMEPLATE = (35.3, 7.72, 39.1, 9.07)      # maker's print on the MINUTES access panel: x0, y0, x1, y1
# Bright screw heads that both reference frames show. On the strips between the modules and on the end strips
# they sit at two heights; on the lower edge of the panes of the HOURS and MINUTES windows; along the lip; one
# at the right edge of the DAYS cell and one at the left of the SECONDS cell.
SCREW_R = 0.09
SCREW_Y = (1.0, 7.17)
SCREWS_PANE = ((18.3, 21.6, 37.8, 41.1, 46.0), 7.12)
SCREWS_LIP = (-3.8, 2.4, 8.4, 13.4, 21.6, 29.8, 37.9, 46.4, 49.4, 59.5, 69.7)
SCREWS_FACE = ((13.4, 7.17), (54.7, 8.58))

SIGN_X0, SIGN_Y0, SIGN_X1, SIGN_Y1 = L.SIGN
SIGN_ZF, SIGN_ZB = -0.25, 2.3
SIGN_DUST = 0.07                          # optical thickness of the dust on the face of the sign
SIGN_FRAME_W = 0.45                       # members of the frame of the sign
SIGN_FACE_Z = SIGN_ZF + 0.14              # plane of the face, behind the front of the frame
SIGN_GLOSS = (0.63, 0.19, 0.1)            # mirror reflection of the face, as a share of a clear coat's: the red
                                          # coat, the open sheet of the letters; roughness of both
# Open frame between the sign and the number panels. Reference frame 1 shows its upper member at Y 20.25 .. 20.62,
# the lower edge of its bays at 24.05 and the post in the middle at X 32.65 .. 33.17, measured on the plane Z 0;
# the frame stands in the plane of the panel frames, where that camera sees everything 0.13 higher. It stands on
# the frames of the panels: both reference frames show its lower member and theirs as one band with a faint line
# along the middle. Under the frame of the sign both show a dark band, 0.45 high where the camera is level
# (frame 2), and nothing in it: the gap stays open.
STAND_Y0, STAND_Y1 = 20.12, L.PANEL_Y0
STAND_W, STAND_POST, STAND_BAY_Y1 = 0.35, (32.65, 33.15), 23.90
PANEL_ZF, PANEL_ZB = 0.20, 3.0
PANEL_FRAME_W = 0.45                      # frame members: 0.40 to 0.51 in reference frame 1 (fits across three joints)
# The dark line between the frames of two panels: 0.16 to 0.23 in reference frame 1 (between the half levels of
# the two edges, on a pitch that this frame shows 2 % too large), 0.15 to 0.19 in frame 2. The frames stand
# out sideways over their boxes by what the pitch leaves. A strip closes the joint behind the frame fronts. It is
# shallow: from below (frame 1) the joint reads as dark as the black faces, and from the right (frame 2), where
# one side of it is in view as well, only a little darker than they are.
PANEL_JOINT = 0.18
PANEL_JOINT_STEP = 0.10
# Number panels (docs/SPEC.md, "Number panels"): a matt black face behind the lip of the frame, with the pieces
# of the numeral set into it flush: flat pieces of a white translucent sheet with a smooth surface. Unlit they
# are sharp on their lower and right edges and soft over 0.35 to 0.5 on the upper ones (frame 1) and on the upper
# and left ones (frame 2), lit they are sharp all round: a rim that shades them under a broad lamp. The compact
# key lamp of the rig would draw that as a hard dark band, which the frames do not show; hence no relief.
FACE_STEP = 0.05
# The wall (docs/SPEC.md, "Wall"): rows of perforated sheets, each in a light rim, with a channel between the
# rows and between neighbours. Clamp plates bridge the channels between the rows. The wall is not parallel
# to the board: it recedes towards the bottom. The shadows of the unit and of the number panels on it, and the
# parallax between the two reference frames, put it 4.4 units behind the LED plane under the unit and about
# 6.5 under the number panels; the tubes the unit hangs on, which stay parallel to the board, limit how far
# it can come forward above the unit.
WALL_Z = 4.8                              # wall plane at Y = WALL_PIVOT_Y
WALL_PIVOT_Y = 17.5
WALL_LEAN = 0.065                         # dZ / dY of the wall plane: 3.7 degrees
RIM_W = 0.45
WALL_RAILS_Y = [-10.5, 18.02, 42.5]       # centre lines of the channels between the rows
WALL_RAIL_SEP = [1.45, 1.80, 1.92]        # distance between the two rims at a channel, centre to centre
WALL_BRACKETS = {0: [-24.3, -3.45, 9.1, 22.4, 50.9, 62.75, 81.4, 93.1],
                 1: [-19.1, 5.75, 65.8, 89.9],
                 2: [-24.3, -3.45, 9.1, 22.4, 50.9, 62.75, 81.4, 93.1]}
WALL_COLS = [                             # sheets of every row: (x0, x1), outer size including the rim
    [(-31.0, 17.63), (19.22, 52.23), (53.67, 100.6)],
    [(-31.0, 8.93), (10.22, 61.22), (62.70, 100.6)],
    [(-31.0, 17.63), (19.22, 52.23), (53.67, 100.6)],
    [(-31.0, -16.57), (-15.48, 34.93), (36.00, 100.6)],
]
WALL_CAPS_X, WALL_CAPS_Y = (9.57, 61.96), 11.65    # small caps across the seams of the second row
WALL_RGB = (0.0611, 0.0595, 0.0516)       # paint of the sheets, linear Rec.709
# Tone of every sheet relative to that paint (the sheets have not aged alike). Read from reference frame 1 where
# the sheet is seen (second row: left 0.86, middle 1.2, right 0.98; third row: left 1.12, right 1.2; top row
# and the left and middle sheet of the bottom row), chosen elsewhere. A tuple (y0, g0, y1, g1) is a tone that
# changes from g0 above Y = y0 to g1 below Y = y1: the middle sheet of the bottom row is light near its top.
WALL_TONE = [
    [1.20, 0.97, 0.75],
    [0.86, 1.20, 0.98],
    [1.12, 1.00, 1.20],
    [1.00, (47.0, 1.40, 50.5, 0.78), (47.0, 1.25, 51.5, 0.90)],
]
WALL_RIM_Z = 0.30                         # the flat front of a rim stands this far in front of its sheet
# The sheen of a rim is 1 - RIM_OWN / 2 to 1 + RIM_OWN / 2 times that of the wear it shares with the other rim
# of its channel, in patches of its own (mat_rim). In frame 1 the two rims of the middle channel left of the
# unit differ below two units (their levels less the mean over six units correlate 0.55) and agree above it
# (means over two units: 0.88).
RIM_OWN = 1.8
# Between the rims of two rows, and of two neighbours, lies the face of what the sheets are fastened to: a dark
# band from rim to rim, this far behind the front of the rims; the sides of the rims reach back to it.
# Under the upper rim of the middle channel reference frame 2 (11 degrees below) shows a dark line 0.10 to 0.15
# high and frame 1 (37 degrees below) the underside of the rim 0.5 high, then 0.4 of the band in the shadow
# of the rim and 0.45 of it lit.
WALL_BAND = 0.72
WALL_PLATE_W = (1.45, 1.70, 1.85)         # width of the clamp plates of the three channels (top 1.4 to 1.6 in
#                                           both frames, middle 1.6 to 1.8, lower 1.8 to 1.9 in frame 1); they
#                                           reach 0.5 beyond both rims (2.75, 3.2 and 3.3 high in the frames)
# Round bolt head in the middle of a plate: radius, height and the radius of its edge. Measured on the plates
# of the middle channel at X 65.8 and 5.75: the lit top is 4.8 and 4.3 pixels wide and 4.4 and 4.2 high at
# half level in frame 1 (12.9 pixels a unit) and 7.4 wide and 6.9 high in frame 2 (X 65.8; 18.6 a unit, seen
# 23 degrees from the right), 0.33 to 0.43 across. Under it lies a shadow 2.5 to 3 pixels thick in frame 1
# (sRGB level 27 to 34 on a plate of 47) and 3.8 to 5 in frame 2 (15 to 23 on 54), and frame 2 has a band 3
# to 4 wide at its right (36 to 51): the shadow of a head a quarter unit high under the key lamp, seen from 37
# and from 10 degrees below. The top is even in frame 2, its lightest pixel at the upper right edge, and the
# frames show no ring round it. So: a stud, flat on top, with a tight edge. In the pool four fifths of what a
# plate reflects into frame 1 is sheen, which a face turned 15 degrees away loses, so an edge rounded over
# 0.08 shows as a dark ring (0.7 to 0.8 of the plate) all round the head and leaves the lit top a quarter
# narrower. The earlier head, 0.64 across and 0.12 high, was 8 pixels wide in frame 1 and 11 in frame 2 and
# threw a shadow 1 to 1.5 pixels thick.
WALL_BOLT_R, WALL_BOLT_H, WALL_BOLT_EDGE = 0.22, 0.25, 0.03
# The top of a head against its plate, sRGB level: 1.29, 1.18 and 1.18 in frame 1 (X 65.8: 60.5 on 47; X 5.75:
# 52.6 on 44.5; X 89.9: 39 on 33) and 1.20 and 1.07 in frame 2 (X 65.8: 66.5 on 55.5; X 89.9: 45.5 on 42.5),
# linear 1.4 to 1.6 but for the last. A flat top in the paint of its plate reads as the plate, 1.00 to 1.04 in
# both frames, however high it stands. That the top of the head is smoother than the plate, with this many
# times its sheen, is an inference: most of what a plate of the middle channel reflects into either frame is
# sheen, and the top then reads 1.24, 1.23 and 1.25 of its plate in frame 1 and 1.25 and 1.30 in frame 2 (the
# frame's 1.07 at X 89.9 is not reached). A paint 1.4 times lighter with 1.6 times the sheen read 1.30 and
# 1.32 in frame 2.
WALL_BOLT_SHEEN = 1.65
# Plates across an upright seam: centre X, Y, length, width. Reference frame 1 shows three: one in the bottom row
# and two on the left seam of the top row, 6.25 and 16.0 above the middle of the top channel (the upper one lies
# above the product view). The other seam of the top row has none from the channel up to Y -30.
WALL_SEAM_PLATES = [(-16.03, 53.2, 3.3, 1.65), (18.42, -16.75, 3.3, 1.65), (18.42, -26.5, 3.3, 1.65)]
POLES_X = (3.92, 61.7)                    # the two tubes the unit hangs on
POLE_Z, POLE_R = 1.4, 0.44
# Flat block under the unit where a tube leaves it: width, depth and thickness, its rear edge at the back of the
# tube. Reference frame 1, from 38 degrees below, shows an even patch 24 pixels wide (the tube: 11.8) and 13 to
# 16 high between the lower front edge of the unit and the tube, and no front face; frame 2 shows nothing that
# stands out under the unit.
POLE_BLOCK = (1.8, 1.8, 0.2)
SLOT_PITCH = (2.40, 1.60)
# Slots of a cluster: length, gap between the two of a row, height, gap between the two rows. Fitted to the mean
# of 88 to 117 clusters of the right wall in reference frame 2 (19 to 23 pixels per unit), ends round: square
# ends leave 2.5 times the residual.
SLOT_SIZE = (0.56, 0.26, 0.21, 0.12)
WALL_PRESS = 0.025                        # depth to which a sheet is pressed in around every cluster
# Grime along the columns of clusters. Between the rows of clusters a sheet is darker along the columns than
# between them, the same way round in both reference frames, which are lit from different sides (a relief would
# swap its light and its shadow side), in stripes that run from the top of a sheet to its bottom. The frames
# have the columns at a pitch of 2.55 to 2.61 left of the unit (frame 1) and 2.21 to 2.29 on the right wall
# (frame 2); folded at that pitch the brightness between the rows of clusters swings by 9 to 13 percent of
# its mean over three units (first harmonic) on the left sheet of the third row and on the right sheet of the
# second row, the light stripe between two columns narrower than the dark one, and by 1 percent on the middle
# sheet of the bottom row. How much darker a column is than what lies between two columns, per sheet; where
# the frames do not resolve a sheet, like the three that have it.
WALL_GRIME = [
    [0.17, 0.17, 0.17],
    [0.17, 0.17, 0.17],
    [0.17, 0.17, 0.17],
    [0.17, 0.02, 0.17],
]

CAM_FRONT = dict(x=L.PLATE_CX, y=L.PLATE_CY, dist=200.0)


def wall_z(y):
    """Board Z of the wall plane at board Y."""
    return WALL_Z + WALL_LEAN * (y - WALL_PIVOT_Y)


def wall_rows():
    """(y0, y1) of the sheet rows, outer size including the rims."""
    ys = [-70.0]
    for yc, sep in zip(WALL_RAILS_Y, WALL_RAIL_SEP):
        ys += [yc - sep / 2 + RIM_W / 2, yc + sep / 2 - RIM_W / 2]
    ys.append(100.0)
    return [(ys[2 * i], ys[2 * i + 1]) for i in range(len(WALL_COLS))]


def emitter_group(eid):
    return eid.replace(".", "_")


def c709(r, g=None, b=None):
    """Linear Rec.709 colour -> linear Rec.2020 RGBA tuple."""
    if g is None:
        g = b = r
    v = M709_2020 @ np.array([r, g, b], dtype=float)
    return (float(v[0]), float(v[1]), float(v[2]), 1.0)


# ------------------------------------------------------------------------------------------ mesh helpers
def P3(x, y, z):
    return (x * S, z * S, -y * S)


class Scene:
    def __init__(self):
        self.coll = None

    def link(self, obj):
        self.coll.objects.link(obj)
        return obj


def _mesh_obj(sc, name, verts, faces, mat=None, smooth=False, uvs=None):
    me = bpy.data.meshes.new(name)
    me.from_pydata([P3(*v) for v in verts], [], faces)
    me.update()
    if smooth:
        me.polygons.foreach_set("use_smooth", [True] * len(me.polygons))
    if uvs is not None:
        uv = me.uv_layers.new(name="UVMap")
        data = uv.data
        for poly in me.polygons:
            for li in poly.loop_indices:
                vi = me.loops[li].vertex_index
                data[li].uv = uvs(verts[vi])
    ob = bpy.data.objects.new(name, me)
    if mat is not None:
        me.materials.append(mat)
    sc.link(ob)
    return ob


def box(sc, name, x0, x1, y0, y1, z0, z1, mat=None, uvs=None):
    v = [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
         (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]
    # outward normals in Blender space (board z0 = front)
    f = [(0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (3, 7, 6, 2), (0, 4, 7, 3), (1, 2, 6, 5)]
    return _mesh_obj(sc, name, v, f, mat, uvs=uvs)


def quad(sc, name, x0, x1, y0, y1, z, mat=None, uvs=None, flip=False):
    v = [(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)]
    f = [(0, 1, 2, 3)] if flip else [(0, 3, 2, 1)]          # default: normal toward the viewer
    return _mesh_obj(sc, name, v, f, mat, uvs=uvs)


def plate_with_holes(sc, name, rect, holes, z0, z1, mat=None):
    """Solid plate x0,y0,x1,y1 between z0 (front) and z1 with rectangular through holes."""
    x0, y0, x1, y1 = rect
    xs = sorted({x0, x1} | {h[0] for h in holes} | {h[2] for h in holes})
    ys = sorted({y0, y1} | {h[1] for h in holes} | {h[3] for h in holes})
    nx, ny = len(xs), len(ys)
    present = np.ones((nx - 1, ny - 1), bool)
    for i in range(nx - 1):
        for j in range(ny - 1):
            cx, cy = (xs[i] + xs[i + 1]) / 2, (ys[j] + ys[j + 1]) / 2
            for h in holes:
                if h[0] < cx < h[2] and h[1] < cy < h[3]:
                    present[i, j] = False
    verts = [(xs[i], ys[j], z) for z in (z0, z1) for j in range(ny) for i in range(nx)]

    def vid(i, j, k):
        return k * nx * ny + j * nx + i
    faces = []
    for i in range(nx - 1):
        for j in range(ny - 1):
            if not present[i, j]:
                continue
            faces.append((vid(i, j, 0), vid(i, j + 1, 0), vid(i + 1, j + 1, 0), vid(i + 1, j, 0)))
            faces.append((vid(i, j, 1), vid(i + 1, j, 1), vid(i + 1, j + 1, 1), vid(i, j + 1, 1)))
            if i == 0 or not present[i - 1, j]:
                faces.append((vid(i, j, 0), vid(i, j, 1), vid(i, j + 1, 1), vid(i, j + 1, 0)))
            if i == nx - 2 or not present[i + 1, j]:
                faces.append((vid(i + 1, j, 0), vid(i + 1, j + 1, 0), vid(i + 1, j + 1, 1), vid(i + 1, j, 1)))
            if j == 0 or not present[i, j - 1]:
                faces.append((vid(i, j, 0), vid(i + 1, j, 0), vid(i + 1, j, 1), vid(i, j, 1)))
            if j == ny - 2 or not present[i, j + 1]:
                faces.append((vid(i, j + 1, 0), vid(i, j + 1, 1), vid(i + 1, j + 1, 1), vid(i + 1, j + 1, 0)))
    return _mesh_obj(sc, name, verts, faces, mat)


def plate_with_inserts(sc, name, rect, polys, z, mat=None, insert_mat=None):
    """Plate x0,y0,x1,y1 in the plane Z = z with pieces of any outline set into it flush (`polys`: lists of (x, y)
    in board units, which may touch or overlap). Two objects that share the plane without overlapping: the plate
    around the pieces (`name`) and the pieces (`name`_inserts)."""
    x0, y0, x1, y1 = rect
    pts, edges = [], []
    for loop in [[(x0, y0), (x1, y0), (x1, y1), (x0, y1)]] + polys:
        o = len(pts)
        pts += [Vector((x, -y)) for x, y in loop]              # y up, as the viewer sees the board
        edges += [(o + i, o + (i + 1) % len(loop)) for i in range(len(loop))]
    pts, _, tris, _, _, _ = delaunay_2d_cdt(pts, edges, [], 0, 1e-6)

    def inside(p, loop):
        hit = False
        for (ax, ay), (bx, by) in zip(loop, loop[1:] + loop[:1]):
            if (ay > p[1]) != (by > p[1]) and p[0] < ax + (p[1] - ay) * (bx - ax) / (by - ay):
                hit = not hit
        return hit
    plate, inserts = [], []
    for tri in tris:
        a, b, c = (pts[i] for i in tri)
        if (b - a).cross(c - a) < 0:
            tri = tri[::-1]                                    # counter-clockwise: the normal points to the viewer
        centre = ((a.x + b.x + c.x) / 3, -(a.y + b.y + c.y) / 3)
        (inserts if any(inside(centre, loop) for loop in polys) else plate).append(tuple(tri))
    verts = [(p.x, -p.y, z) for p in pts]
    _mesh_obj(sc, name, verts, plate, mat)
    _mesh_obj(sc, name + "_inserts", verts, inserts, insert_mat)


def frame(sc, name, rect, w, z0, z1, mat=None):
    """Rectangular frame of member width w."""
    x0, y0, x1, y1 = rect
    return plate_with_holes(sc, name, rect, [(x0 + w, y0 + w, x1 - w, y1 - w)], z0, z1, mat)


def open_box(sc, name, x0, x1, y0, y1, z0, z1, mat=None):
    """Five inward-facing walls: sides and back (z1); open at z0."""
    v = [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
         (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]
    f = [(4, 7, 6, 5), (0, 4, 5, 1), (3, 2, 6, 7), (0, 3, 7, 4), (1, 5, 6, 2)]
    return _mesh_obj(sc, name, v, f, mat)


def dome_verts(cx, cy, zbase, r, height, seg=20, rings=7, skirt=0.0):
    """Dome with apex toward the viewer (negative board Z). Returns verts, faces."""
    verts = [(cx, cy, zbase - height)]
    for i in range(1, rings + 1):
        a = (math.pi / 2) * i / rings
        rr, zz = r * math.sin(a), zbase - height * math.cos(a)
        for s in range(seg):
            t = 2 * math.pi * s / seg
            verts.append((cx + rr * math.cos(t), cy + rr * math.sin(t), zz))
    faces = []
    for s in range(seg):
        faces.append((0, 1 + (s + 1) % seg, 1 + s))
    for i in range(1, rings):
        b0, b1 = 1 + (i - 1) * seg, 1 + i * seg
        for s in range(seg):
            s2 = (s + 1) % seg
            faces.append((b0 + s, b0 + s2, b1 + s2, b1 + s))
    if skirt > 0:
        b0 = 1 + (rings - 1) * seg
        n0 = len(verts)
        for s in range(seg):
            t = 2 * math.pi * s / seg
            verts.append((cx + r * math.cos(t), cy + r * math.sin(t), zbase + skirt))
        for s in range(seg):
            s2 = (s + 1) % seg
            faces.append((b0 + s, b0 + s2, n0 + s2, n0 + s))
    return verts, faces


def merged(sc, name, parts, mat=None, smooth=True):
    verts, faces = [], []
    for v, f in parts:
        o = len(verts)
        verts += v
        faces += [tuple(i + o for i in ff) for ff in f]
    return _mesh_obj(sc, name, verts, faces, mat, smooth=smooth)


def cylinder_y(x, z, y0, y1, r, seg=28):
    """Vertical (board Y) cylinder side wall with caps."""
    verts, faces = [], []
    for y in (y0, y1):
        for s in range(seg):
            t = 2 * math.pi * s / seg
            verts.append((x + r * math.cos(t), y, z + r * math.sin(t)))
    for s in range(seg):
        s2 = (s + 1) % seg
        faces.append((s, seg + s, seg + s2, s2))
    faces.append(tuple(range(seg)))
    faces.append(tuple(range(2 * seg - 1, seg - 1, -1)))
    return verts, faces


def cylinder_x(y, z, x0, x1, r, seg=20):
    verts, faces = [], []
    for x in (x0, x1):
        for s in range(seg):
            t = 2 * math.pi * s / seg
            verts.append((x, y + r * math.cos(t), z + r * math.sin(t)))
    for s in range(seg):
        s2 = (s + 1) % seg
        faces.append((s, s2, seg + s2, seg + s))
    faces.append(tuple(range(seg - 1, -1, -1)))
    faces.append(tuple(range(seg, 2 * seg)))
    return verts, faces


def lathe(cx, cy, profile, seg=32):
    """Surface turned about the board normal through (cx, cy). `profile`: (radius, z) along the side that the
    viewer sees, from the axis outwards; a radius of 0 is a point on the axis. Returns verts, faces."""
    verts, faces, rings = [], [], []
    for r, z in profile:
        n = 1 if r <= 0 else seg
        rings.append(range(len(verts), len(verts) + n))
        turn = [2 * math.pi * s / n for s in range(n)]
        verts += [(cx + r * math.cos(a), cy + r * math.sin(a), z) for a in turn]
    for a, b in zip(rings, rings[1:]):
        for s in range(seg):
            s2 = (s + 1) % seg
            faces.append((a[0], b[s2], b[s]) if len(a) == 1 else (a[s], a[s2], b[s2], b[s]))
    return verts, faces


def lamp_section(n=12):
    """Section of the glass of an indicator lamp (LAMP_LENS): (radius, height above the ring) from the axis to the
    foot, part of a sphere."""
    a, rise = LAMP_LENS
    rs = (a * a + rise * rise) / (2 * rise)
    tm = math.asin(a / rs)
    angles = [tm * i / n for i in range(n + 1)]
    return [(rs * math.sin(t), rise - rs * (1 - math.cos(t))) for t in angles]


def set_smooth_by_angle(ob, angle=35.0):
    """Smooth shading with sharp edges above the angle (Blender 4.1+: per-edge sharpness)."""
    me = ob.data
    me.polygons.foreach_set("use_smooth", [True] * len(me.polygons))
    bm = bmesh.new()
    bm.from_mesh(me)
    lim = math.radians(angle)
    for e in bm.edges:
        if len(e.link_faces) == 2:
            e.smooth = e.calc_face_angle(0.0) < lim
        else:
            e.smooth = False
    bm.to_mesh(me)
    bm.free()


# ------------------------------------------------------------------------------------------- node helpers
def _ensure_nodes(idblock):
    if getattr(idblock, "node_tree", None) is None:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            idblock.use_nodes = True
    return idblock.node_tree


class NT:
    """Small wrapper to write node trees compactly."""

    def __init__(self, name):
        self.mat = bpy.data.materials.new(name)
        self.nt = _ensure_nodes(self.mat)
        for n in list(self.nt.nodes):
            self.nt.nodes.remove(n)
        self.out = self.nt.nodes.new("ShaderNodeOutputMaterial")
        self._tc = None

    def n(self, kind, **props):
        node = self.nt.nodes.new(kind)
        for k, v in props.items():
            setattr(node, k, v)
        return node

    def link(self, a, b):
        self.nt.links.new(a, b)

    def val(self, v):
        node = self.n("ShaderNodeValue")
        node.outputs[0].default_value = v
        return node.outputs[0]

    def rgb(self, c):
        node = self.n("ShaderNodeRGB")
        node.outputs[0].default_value = c
        return node.outputs[0]

    def _in(self, sock, v):
        if isinstance(v, bpy.types.NodeSocket):
            self.link(v, sock)
        elif v is not None:
            sock.default_value = v

    def math(self, op, a, b=None, c=None, clamp=False):
        node = self.n("ShaderNodeMath", operation=op, use_clamp=clamp)
        self._in(node.inputs[0], a)
        if b is not None:
            self._in(node.inputs[1], b)
        if c is not None:
            self._in(node.inputs[2], c)
        return node.outputs[0]

    def mix_rgb(self, fac, a, b, blend="MIX"):
        node = self.n("ShaderNodeMix", data_type="RGBA", blend_type=blend, clamp_factor=True)
        self._in(node.inputs[0], fac)
        self._in(node.inputs[6], a)
        self._in(node.inputs[7], b)
        return node.outputs[2]

    def mix_f(self, fac, a, b):
        node = self.n("ShaderNodeMix", data_type="FLOAT", clamp_factor=True)
        self._in(node.inputs[0], fac)
        self._in(node.inputs[2], a)
        self._in(node.inputs[3], b)
        return node.outputs[0]

    def mix_shader(self, fac, a, b):
        node = self.n("ShaderNodeMixShader")
        self._in(node.inputs[0], fac)
        self.link(a, node.inputs[1])
        self.link(b, node.inputs[2])
        return node.outputs[0]

    def add_shader(self, a, b):
        node = self.n("ShaderNodeAddShader")
        self.link(a, node.inputs[0])
        self.link(b, node.inputs[1])
        return node.outputs[0]

    def coords(self):
        if self._tc is None:
            self._tc = self.n("ShaderNodeTexCoord")
        return self._tc.outputs["Object"]

    def uv(self):
        if self._tc is None:
            self._tc = self.n("ShaderNodeTexCoord")
        return self._tc.outputs["UV"]

    def noise(self, scale, detail=4.0, rough=0.55, distortion=0.0, offset=(0, 0, 0), stretch=(1, 1, 1), dims="3D"):
        mp = self.n("ShaderNodeMapping")
        mp.inputs["Location"].default_value = offset
        mp.inputs["Scale"].default_value = stretch
        self.link(self.coords(), mp.inputs["Vector"])
        node = self.n("ShaderNodeTexNoise", noise_dimensions=dims)
        self.link(mp.outputs[0], node.inputs["Vector"])
        node.inputs["Scale"].default_value = scale
        node.inputs["Detail"].default_value = detail
        node.inputs["Roughness"].default_value = rough
        node.inputs["Distortion"].default_value = distortion
        return node.outputs[0]

    def ramp(self, fac, lo, hi):
        """Smooth 0..1 step between lo and hi."""
        node = self.n("ShaderNodeMapRange", interpolation_type="SMOOTHSTEP")
        self._in(node.inputs["Value"], fac)
        node.inputs["From Min"].default_value = lo
        node.inputs["From Max"].default_value = hi
        return node.outputs["Result"]

    def curve(self, fac, knots):
        """Smooth curve through the knots (position, value) of `fac`, flat before the first and after the last."""
        out = knots[0][1]
        for (a, va), (b, vb) in zip(knots, knots[1:]):
            if vb != va:
                out = self.math("ADD", out, self.math("MULTIPLY", self.ramp(fac, a, b), vb - va))
        return out

    def image(self, path, vec=None, colorspace="Non-Color", extension="EXTEND", interp="Cubic"):
        img = bpy.data.images.load(path, check_existing=True)
        img.colorspace_settings.name = colorspace
        node = self.n("ShaderNodeTexImage", image=img, extension=extension, interpolation=interp)
        self.link(vec if vec is not None else self.uv(), node.inputs["Vector"])
        return node

    def bump(self, height, strength=1.0, distance=0.001, normal=None):
        node = self.n("ShaderNodeBump")
        node.inputs["Strength"].default_value = strength
        node.inputs["Distance"].default_value = distance
        self._in(node.inputs["Height"], height)
        if normal is not None:
            self.link(normal, node.inputs["Normal"])
        return node.outputs["Normal"]

    def bevel(self, radius=0.0005, samples=4):
        node = self.n("ShaderNodeBevel", samples=samples)
        node.inputs["Radius"].default_value = radius
        return node.outputs["Normal"]

    def principled(self, **inputs):
        node = self.n("ShaderNodeBsdfPrincipled")
        for k, v in inputs.items():
            self._in(node.inputs[k], v)
        return node

    def diffuse(self, color, rough=0.0, normal=None):
        node = self.n("ShaderNodeBsdfDiffuse")
        self._in(node.inputs["Color"], color)
        node.inputs["Roughness"].default_value = rough
        if normal is not None:
            self.link(normal, node.inputs["Normal"])
        return node.outputs[0]

    def glossy(self, color, rough, normal=None, distribution=None):
        try:
            node = self.n("ShaderNodeBsdfAnisotropic")
        except RuntimeError:
            node = self.n("ShaderNodeBsdfGlossy")
        if distribution:
            node.distribution = distribution
        self._in(node.inputs["Color"], color)
        self._in(node.inputs["Roughness"], rough)
        if normal is not None:
            self.link(normal, node.inputs["Normal"])
        return node.outputs[0]

    def translucent(self, color, normal=None):
        node = self.n("ShaderNodeBsdfTranslucent")
        self._in(node.inputs["Color"], color)
        if normal is not None:
            self.link(normal, node.inputs["Normal"])
        return node.outputs[0]

    def transparent(self, color):
        node = self.n("ShaderNodeBsdfTransparent")
        self._in(node.inputs["Color"], color)
        return node.outputs[0]

    def emission(self, color, strength):
        """Emission. Cycles samples the surface as a light only when a component of colour times strength is
        above 0.5, taking 1 for an input that is wired to anything but a constant (Shader::estimate_emission).
        At the strengths of the bake (DEFAULT_VALUES) every emitter of the scene is above that but the blue
        indicator lamp, whose material says so itself (mat_lens); a label below 0.90, a numeral panel below 0.45
        or a sign below 0.48 would fall under it and had to say so as well."""
        node = self.n("ShaderNodeEmission")
        self._in(node.inputs["Color"], color)
        self._in(node.inputs["Strength"], strength)
        return node.outputs[0]

    def fresnel(self, ior=1.5, normal=None):
        node = self.n("ShaderNodeFresnel")
        node.inputs["IOR"].default_value = ior
        if normal is not None:
            self.link(normal, node.inputs["Normal"])
        return node.outputs[0]

    def facing_front(self):
        """Cosine between the shading normal and the direction to the viewer side (board -Z = Blender -Y)."""
        g = self.n("ShaderNodeNewGeometry")
        sep = self.n("ShaderNodeSeparateXYZ")
        self.link(g.outputs["Normal"], sep.inputs[0])
        return self.math("MULTIPLY", sep.outputs["Y"], -1.0, clamp=True)

    def facing_up(self):
        g = self.n("ShaderNodeNewGeometry")
        sep = self.n("ShaderNodeSeparateXYZ")
        self.link(g.outputs["Normal"], sep.inputs[0])
        return self.math("MAXIMUM", sep.outputs["Z"], 0.0)

    def surface(self, shader):
        self.link(shader, self.out.inputs["Surface"])
        return self.mat


# --------------------------------------------------------------------------------------------- materials
def mat_paint(name, color, rough=0.55, var=0.12, grain=0.25, wear=0.0, wear_scale=60.0, metal=(0.55, 0.56, 0.57),
              dust=0.25, bevel=0.0006, mottle_scale=9.0, seed=0.0, spec=0.5, chips=0.0, smudge=0.0):
    """Painted metal. `wear` 0..1 is the share of bare metal showing through (large patches and scratches),
    `chips` adds small chips. Dust lightens upward-facing surfaces."""
    t = NT(name)
    off = (seed * 3.1, seed * 1.7, seed * 2.3)
    base = t.rgb(color)
    big = t.noise(mottle_scale, detail=5.0, rough=0.6, distortion=0.4, offset=off)
    fine = t.noise(900.0, detail=2.0, rough=0.5, offset=off)
    # colour variation (multiplicative)
    k = t.math("ADD", t.math("MULTIPLY", t.math("SUBTRACT", big, 0.5), 2.0 * var), 1.0)
    if smudge > 0:
        sm = t.noise(mottle_scale * 4.5, detail=4.0, rough=0.65, distortion=0.8, offset=(off[2], off[0], off[1]))
        k = t.math("MULTIPLY", k, t.math("ADD", t.math("MULTIPLY", t.math("SUBTRACT", sm, 0.5), 2.0 * smudge), 1.0))
    col = t.mix_rgb(1.0, base, k, blend="MULTIPLY")
    rgh = t.math("ADD", rough, t.math("MULTIPLY", t.math("SUBTRACT", big, 0.5), 0.25), clamp=True)
    metallic = 0.0
    if wear > 0 or chips > 0:
        w1 = t.noise(wear_scale, detail=6.0, rough=0.7, distortion=1.5, offset=(off[0] + 5, off[1], off[2]))
        w2 = t.noise(wear_scale * 7.0, detail=3.0, rough=0.6, offset=(off[0], off[1] + 9, off[2]),
                     stretch=(0.15, 1, 1))
        lo = 1.0 - wear
        m = t.ramp(t.math("ADD", t.math("MULTIPLY", w1, 0.75), t.math("MULTIPLY", w2, 0.25)), lo * 0.62 + 0.18,
                   lo * 0.62 + 0.26)
        if chips > 0:
            w3 = t.noise(wear_scale * 2.2, detail=2.0, rough=0.5, offset=(off[0], off[1], off[2] + 13))
            m = t.math("MAXIMUM", m, t.ramp(w3, 0.80 - 0.1 * chips, 0.83 - 0.1 * chips))
        mc = t.rgb((*metal, 1.0))
        col = t.mix_rgb(m, col, mc)
        rgh = t.mix_f(m, rgh, 0.58)
        metallic = m
    if dust > 0:
        up = t.facing_up()
        dn = t.noise(25.0, detail=4.0, rough=0.7, offset=off)
        d = t.math("MULTIPLY", t.math("MULTIPLY", t.math("POWER", up, 2.0), dust),
                   t.math("ADD", 0.5, t.math("MULTIPLY", dn, 0.8)), clamp=True)
        col = t.mix_rgb(d, col, t.rgb(c709(0.32, 0.31, 0.29)))
        rgh = t.mix_f(d, rgh, 0.9)
    nrm = t.bevel(bevel) if bevel else None
    if grain > 0:
        nrm = t.bump(fine, strength=grain, distance=0.00015, normal=nrm)
    p = t.principled(**{"Base Color": col, "Roughness": rgh, "Metallic": metallic, "Specular IOR Level": spec})
    if nrm is not None:
        t.link(nrm, p.inputs["Normal"])
    return t.surface(p.outputs[0])


def mat_plain(name, color, rough=0.5, metallic=0.0, bevel=0.0, spec=0.5):
    t = NT(name)
    p = t.principled(**{"Base Color": color, "Roughness": rough, "Metallic": metallic, "Specular IOR Level": spec})
    if bevel:
        t.link(t.bevel(bevel), p.inputs["Normal"])
    return t.surface(p.outputs[0])


def mat_label(name, mask_path, letter_refl, letter_trans, plate_color):
    """Label sheet: an opaque matt black mask with translucent letters, lit by the lamp behind it. The letters
    reflect only a little of the room's light."""
    t = NT(name)
    m = t.image(mask_path).outputs["Color"]
    n2 = t.noise(30.0, detail=5.0, rough=0.7)
    k = t.math("SUBTRACT", 1.0, t.math("MULTIPLY", t.ramp(n2, 0.45, 0.95), 0.10))     # slight unevenness
    plate = t.principled(**{"Base Color": plate_color, "Roughness": 0.85, "Specular IOR Level": 0.06})
    letter = t.add_shader(t.diffuse(t.mix_rgb(1.0, t.rgb(letter_refl), k, blend="MULTIPLY")),
                          t.translucent(t.mix_rgb(1.0, t.rgb(letter_trans), k, blend="MULTIPLY")))
    return t.surface(t.mix_shader(m, plate.outputs[0], letter))


def mat_print(name, mask_path, ink, opacity):
    """Faint print on the paint below it: only the ink is there, the rest of the sheet is clear."""
    t = NT(name)
    m = t.image(mask_path).outputs["Color"]
    return t.surface(t.mix_shader(t.math("MULTIPLY", m, opacity), t.transparent((1, 1, 1, 1)), t.diffuse(ink)))


def dirty(knots, clean, dirt):
    """Curve along a strip that goes from `clean` where the frames' strip is clean to `dirt` where it is dirty
    (knots such as RAIL_DIRT: position, 0 to 1)."""
    return [(p, clean + (dirt - clean) * d) for p, d in knots]


def mat_bare(name, color, grime=0.5, rough=0.6, seed=0.0, scale=60.0, tone=1.0, mottle=1.0, specks=0.0, paint=None,
             ragged=1.2, along="y", soft=False, fine=0.6, streaks=0.0):
    """Sheet metal with worn paint. Where it is bare it is dull and uneven: mottled all over or, with `soft`,
    in soft blotches of about a unit (BARE_BLOT), under a speckle of depth `fine`; with olive-brown grime in
    blotches and, with `specks`, dark chips (BARE_CHIP). `streaks` leaves thin remains of the paint that run
    along the strip (`along`, board "x" or "y"). `tone` scales the metal, `mottle` its unevenness, `grime` the
    blotches; each of these, `specks` and `streaks` is a number, a curve (axis, knots) along board "x" or "y",
    or a list of such curves, which multiply: so a strip can be clean in one stretch and dirty in the next.
    `paint` (colour, (x0, y0, x1, y1)) leaves the paint on inside that board rectangle (None: no end on that
    side), or inside any of a list of rectangles; the ends are rough and wander by `ragged` units, or by a fifth
    number of the rectangle times that. An end in Y can be a list of knots (x, y) instead, for paint that ends
    at a height which changes along the sheet."""
    t = NT(name)
    off = (seed * 2.7, seed * 1.3, seed * 3.9)
    sep = t.n("ShaderNodeSeparateXYZ")
    t.link(t.coords(), sep.inputs[0])
    board = {"x": t.math("MULTIPLY", sep.outputs["X"], 1.0 / S), "y": t.math("MULTIPLY", sep.outputs["Z"], -1.0 / S)}

    def run(v):
        if isinstance(v, list):
            out = run(v[0])
            for w in v[1:]:
                out = t.math("MULTIPLY", out, run(w))
            return out
        return t.curve(board[v[0]], v[1]) if isinstance(v, tuple) else v

    def lay(e):
        """Scale of the texture space that draws a pattern out e times along the strip."""
        return (1.0 / e, 1.0, 1.0) if along == "x" else (1.0, 1.0, 1.0 / e)

    on = lambda v: not isinstance(v, (int, float)) or v > 0
    big = t.noise(scale, detail=5.0, rough=0.65, distortion=0.9, offset=off)
    speck = t.noise(scale * 6.0, detail=3.0, rough=0.6, offset=(off[1], off[2], off[0]))
    if soft:
        blot = t.noise(BARE_BLOT, detail=3.0, rough=0.55, distortion=0.9, offset=(off[2] + 1, off[0] + 2, off[1]),
                       stretch=lay(1.5))
        k = t.math("MULTIPLY", t.math("SUBTRACT", blot, 0.5), 2.0)
    else:
        k = t.math("MULTIPLY", t.math("SUBTRACT", big, 0.5), 1.6)
    k = t.math("ADD", k, t.math("MULTIPLY", t.math("SUBTRACT", speck, 0.5), fine))
    k = t.math("MULTIPLY", t.math("MAXIMUM", t.math("ADD", 1.0, t.math("MULTIPLY", k, run(mottle))), 0.1), run(tone))
    col = t.mix_rgb(1.0, t.rgb(color), k, blend="MULTIPLY")
    g = t.noise(scale * 1.6, detail=5.0, rough=0.7, distortion=1.6, offset=(off[2] + 3, off[0], off[1] + 7))
    col = t.mix_rgb(t.math("MULTIPLY", t.ramp(g, 0.38, 0.72), run(grime)), col, t.rgb(c709(0.040, 0.038, 0.026)))
    if on(specks):
        sp = t.noise(BARE_CHIP, detail=2.0, rough=0.5, offset=(off[1] + 5, off[2], off[0] + 2))
        col = t.mix_rgb(t.math("MULTIPLY", t.ramp(sp, 0.56, 0.68), run(specks)), col, t.rgb(c709(0.012, 0.011, 0.008)))
    rgh = t.math("ADD", rough, t.math("MULTIPLY", t.math("SUBTRACT", big, 0.5), 0.2), clamp=True)
    metallic, spec = 0.35, 0.3
    m = None
    if on(streaks):
        st = t.noise(BARE_STREAK, detail=1.0, rough=0.5, offset=(off[0] + 6, off[2] + 2, off[1]), stretch=lay(7.0))
        m = t.math("MULTIPLY", t.ramp(st, 0.57, 0.63), run(streaks))
    if paint is not None:
        pc, rects = paint
        edge = t.noise(scale * 0.5, detail=4.0, rough=0.7, distortion=1.0, offset=(off[0] + 11, off[1], off[2]))
        wander = t.math("MULTIPLY", t.math("ADD", t.math("MULTIPLY", t.math("SUBTRACT", edge, 0.5), 2.0),
                                           t.math("SUBTRACT", speck, 0.5)), ragged)
        for rc in rects if isinstance(rects, list) else [rects]:
            w = rc[4] if len(rc) > 4 else 1.0
            half = 0.125 * ragged * w
            mr = 1.0
            for axis, lo, hi in (("x", rc[0], rc[2]), ("y", rc[1], rc[3])):
                pos = t.math("ADD", board[axis], wander if w == 1.0 else t.math("MULTIPLY", wander, w))
                for end, sign in ((lo, 1.0), (hi, -1.0)):
                    if end is not None:
                        end = t.curve(board["x"], end) if isinstance(end, list) else end
                        mr = t.math("MULTIPLY", mr, t.ramp(t.math("MULTIPLY", t.math("SUBTRACT", pos, end), sign),
                                                           -half, half))
            m = mr if m is None else t.math("MAXIMUM", m, mr)
    if m is not None:
        pc = paint[0] if paint is not None else c709(0.012, 0.011, 0.008)
        col = t.mix_rgb(m, col, t.mix_rgb(1.0, t.rgb(pc), t.math("ADD", 0.8, t.math("MULTIPLY", big, 0.4)),
                                          blend="MULTIPLY"))
        rgh = t.mix_f(m, rgh, 0.8)
        metallic = t.mix_f(m, 0.35, 0.0)
        spec = t.mix_f(m, 0.3, 0.25)
    nrm = t.bump(speck, strength=0.3, distance=0.0002, normal=t.bevel(0.0006))
    p = t.principled(**{"Base Color": col, "Roughness": rgh, "Metallic": metallic, "Specular IOR Level": spec,
                        "Normal": nrm})
    return t.surface(p.outputs[0])


def mat_module(name, color, rough=0.5, seed=0.0):
    """Face of a digit module: a light grey moulding with a satin sheen."""
    t = NT(name)
    n = t.noise(40.0, detail=3.0, rough=0.6, offset=(seed, seed * 1.9, 0.0))
    col = t.mix_rgb(1.0, t.rgb(color), t.math("ADD", 0.9, t.math("MULTIPLY", n, 0.2)), blend="MULTIPLY")
    p = t.principled(**{"Base Color": col, "Roughness": rough, "Specular IOR Level": 1.0})
    return t.surface(p.outputs[0])


def mat_glass(name, tint=0.34, haze=0.05, dust=0.035):
    """Thin smoked sheet: straight (tinted) transmission, mirror reflection by Fresnel, a little haze."""
    t = NT(name)
    n = t.noise(14.0, detail=5.0, rough=0.7)
    hz = t.math("MULTIPLY", haze, t.math("ADD", 0.4, t.math("MULTIPLY", n, 1.2)))
    tc = t.rgb((tint, tint, tint * 1.02, 1.0))
    body = t.mix_shader(hz, t.transparent(tc), t.translucent(tc))
    body = t.mix_shader(t.math("MULTIPLY", dust, t.math("ADD", 0.3, t.math("MULTIPLY", n, 1.4))), body,
                        t.diffuse(c709(0.5, 0.5, 0.5)))
    wav = t.bump(t.noise(3.0, detail=1.0), strength=0.02, distance=0.002)
    # Light that meets the sheet from behind (LED light on its way out, room light on its way back from the
    # modules) is reflected as from the front. The Fresnel node would treat it as leaving solid glass and mirror
    # everything beyond 42 degrees back into the cavity, so that side uses Schlick's formula for n = 1.49.
    g = t.n("ShaderNodeNewGeometry")
    dot = t.n("ShaderNodeVectorMath", operation="DOT_PRODUCT")
    t.link(g.outputs["Incoming"], dot.inputs[0])
    t.link(g.outputs["Normal"], dot.inputs[1])
    grazing = t.math("SUBTRACT", 1.0, t.math("ABSOLUTE", dot.outputs["Value"]), clamp=True)
    back = t.math("ADD", 0.0387, t.math("MULTIPLY", t.math("POWER", grazing, 5.0), 0.9613))
    sh = t.mix_shader(t.mix_f(g.outputs["Backfacing"], t.fresnel(1.49, wav), back), body,
                      t.glossy((1, 1, 1, 1), 0.015, wav))
    return t.surface(sh)


def mat_led(name, strength, on_color, base=None, a=0.25, power=2.1, beam=0.8):
    """Diffused red LED dome. Emission is brightest at the apex of the dome (profile a + (1 - a) cos^power of
    the angle between the surface normal and the board normal) and falls off away from the board normal as
    cos^beam of the viewing angle (a wide diffused lamp). Measured against the reference frames with
    pipeline/metrology/led_profile.py. The dome itself (`base`) is a pale resin with a soft sheen and no
    glint, so that a lamp that is off does not stand out from the face of its module."""
    t = NT(name)
    base = base or c709(0.10, 0.004, 0.003)
    p = t.principled(**{"Base Color": base, "Roughness": 0.50, "Specular IOR Level": 0.5})
    if strength <= 0:
        return t.surface(p.outputs[0])
    f = t.facing_front()
    prof = t.math("ADD", a, t.math("MULTIPLY", t.math("POWER", f, power), 1.0 - a))
    att = t.n("ShaderNodeAttribute", attribute_name="gain")
    st = t.math("MULTIPLY", t.math("MULTIPLY", prof, strength), att.outputs[2])
    if beam > 0:
        g = t.n("ShaderNodeNewGeometry")
        sep = t.n("ShaderNodeSeparateXYZ")
        t.link(g.outputs["Incoming"], sep.inputs[0])
        cosv = t.math("MAXIMUM", t.math("MULTIPLY", sep.outputs["Y"], -1.0), 0.0)
        st = t.math("MULTIPLY", st, t.math("POWER", cosv, beam))
    hot = t.math("POWER", f, 6.0)
    col = t.mix_rgb(hot, t.rgb(on_color), t.rgb((on_color[0], on_color[1] + 0.03, on_color[2] + 0.002, 1.0)))
    return t.surface(t.add_shader(p.outputs[0], t.emission(col, st)))


def mat_lens_base(name, body):
    """What is seen through the glass of an indicator lamp: the coloured body at the bottom of its well, matte,
    in one dark colour all over."""
    t = NT(name)
    return t.surface(t.diffuse(body))


def mat_lens(name, glint, sheen, strength, on_color, centre, size=1.0):
    """Glass of an indicator lamp: a clear dome that shows the coloured body behind it (mat_lens_base) and
    mirrors the key on its crown as a glint, wider than high: a streak (`glint`, its reflectance) and a sheen
    round it (`sheen` times that reflectance; LAMP_GLOSS), and nothing that lies below the horizontal
    (LAMP_GLOSS_LOW). The numbers of frame 1 stand with the four glasses in
    build_scene. Lit, a small filament lamp shines through it from its axis (`centre`: board X, Y),
    LAMP_FILAMENT above the face: every point of the glass is brightest along the line from the filament. So
    the filament shows as a hot core where one looks at it, and its light also leaves through the flank of the
    glass, onto the ring and the face around it (LAMP_SPILL). The glass itself glows around the core and falls
    off to the rim (`size`: the radius of this glass relative to LAMP_LENS). Gloss and glow depend on the place
    on the glass and the direction of view only, never on the light that falls on it, so the picture stays
    linear in every emitter."""
    t = NT(name)
    g = t.n("ShaderNodeNewGeometry")
    tilt = t.n("ShaderNodeSeparateXYZ")
    t.link(g.outputs["Normal"], tilt.inputs[0])
    (rough, wide), (haze_rough, haze_wide), full, none = LAMP_GLOSS
    facing = t.math("MULTIPLY", tilt.outputs["Y"], -1.0)
    crown = t.ramp(facing, math.cos(math.radians(none)), math.cos(math.radians(full)))
    back = t.n("ShaderNodeVectorMath", operation="REFLECT")       # the mirror direction of the view, reversed
    t.link(g.outputs["Incoming"], back.inputs[0])
    t.link(g.outputs["Normal"], back.inputs[1])
    drop = t.n("ShaderNodeSeparateXYZ")
    t.link(back.outputs["Vector"], drop.inputs[0])
    e0, e1 = (math.sin(math.radians(v)) for v in LAMP_GLOSS_LOW)
    crown = t.math("MULTIPLY", crown, t.ramp(t.math("MULTIPLY", drop.outputs["Z"], -1.0), -e1, -e0))
    across = t.n("ShaderNodeCombineXYZ")
    across.inputs[0].default_value = 1.0

    def lobe(color, rough, wide):
        gloss = t.glossy(t.mix_rgb(crown, (0.0, 0.0, 0.0, 1.0), color), rough)
        gloss.node.distribution = "BECKMANN"      # no skirt
        # a negative anisotropy spreads the gloss along the tangent, here board X: slope x wide along it
        gloss.node.inputs["Anisotropy"].default_value = 1.0 / wide - 1.0
        t.link(across.outputs[0], gloss.node.inputs["Tangent"])
        return gloss

    sheen = (*(sheen * c for c in glint[:3]), 1.0)
    sh = t.add_shader(t.transparent((1.0, 1.0, 1.0, 1.0)),
                      t.add_shader(lobe(glint, rough, wide), lobe(sheen, haze_rough, haze_wide)))
    if strength <= 0:
        return t.surface(sh)
    ray = t.n("ShaderNodeVectorMath", operation="SUBTRACT")
    t.link(g.outputs["Position"], ray.inputs[0])
    ray.inputs[1].default_value = (centre[0] * S, (Z_SKIN - LAMP_FILAMENT[0]) * S, -centre[1] * S)
    unit = t.n("ShaderNodeVectorMath", operation="NORMALIZE")
    t.link(ray.outputs["Vector"], unit.inputs[0])
    dot = t.n("ShaderNodeVectorMath", operation="DOT_PRODUCT")
    t.link(unit.outputs["Vector"], dot.inputs[0])
    t.link(g.outputs["Incoming"], dot.inputs[1])
    core = t.math("EXPONENT", t.math("MULTIPLY", t.math("SUBTRACT", dot.outputs["Value"], 1.0), 1.0 / LAMP_FILAMENT[1]))
    away = t.n("ShaderNodeSeparateXYZ")
    t.link(g.outputs["Incoming"], away.inputs[0])
    low = t.math("SUBTRACT", 1.0, t.ramp(t.math("MULTIPLY", away.outputs["Y"], -1.0), 0.0, LAMP_SPILL[1]))
    core = t.math("MULTIPLY", core, t.math("ADD", 1.0, t.math("MULTIPLY", low, LAMP_SPILL[0] - 1.0)))
    sep = t.n("ShaderNodeSeparateXYZ")
    t.link(ray.outputs["Vector"], sep.inputs[0])
    r2 = t.math("MULTIPLY", t.math("ADD", t.math("POWER", sep.outputs["X"], 2.0), t.math("POWER", sep.outputs["Z"], 2.0)),
                1.0 / (size * LAMP_LENS[0] * S) ** 2)
    glow = t.math("POWER", t.math("SUBTRACT", 1.0, r2, clamp=True), 1.5)
    prof = t.math("ADD", LAMP_GLOW[0], t.math("ADD", t.math("MULTIPLY", glow, LAMP_GLOW[1]),
                                               t.math("MULTIPLY", core, LAMP_FILAMENT[2])))
    mat = t.surface(t.add_shader(sh, t.emission(t.rgb(on_color), t.math("MULTIPLY", prof, strength))))
    # Sampled as a light whatever its colour. Left to itself, Cycles samples an emitting surface as a light only
    # when a component of its colour is above 0.5 (Shader::estimate_emission; the strength, being wired, counts
    # as 1), which left out the blue glass: its light on the face and the screws was then found by chance alone,
    # and at the samples of the bake the denoiser took 11 % of it from the face beside the lamp, the shadows of
    # the screws with it.
    mat.cycles.emission_sampling = "FRONT_BACK"
    return mat


def mat_numeral(name, refl, trans, rough=0.02):
    """Piece of a numeral: a white translucent sheet, 35 % of which reflects diffusely (`refl`) and 65 % lets the
    light of the lamps behind through (`trans`), with a smooth clear surface: reference frame 1 shows thin sharp
    mirror images of a long lamp in the pieces and none in the face around them. The surface is that smooth
    because the key lamp, whose mirror image lies 2.5 units below the numerals for the camera of frame 1, leaves
    no glow on their lower ends there. The clear surface is on the front only: light that meets the sheet from
    behind passes as through the bare sheet."""
    t = NT(name)
    body = t.mix_shader(0.65, t.diffuse(refl), t.translucent(trans))
    g = t.n("ShaderNodeNewGeometry")
    coat = t.math("MULTIPLY", t.fresnel(1.49), t.math("SUBTRACT", 1.0, g.outputs["Backfacing"]))
    return t.surface(t.mix_shader(coat, body, t.glossy((1, 1, 1, 1), rough)))


def mat_gloss_paint(name, color, rough=0.08, var=0.10, dust=0.25, bevel=0.0006, mottle_scale=9.0, seed=0.0,
                    spec=0.5):
    """Dark paint under a smooth clear coat: the frames of the number panels and of the sign and the open frame
    between them. The coat is even: its roughness has no patches and the surface no grain, which a mirror image
    in it (the long lamp in reference frame 1, see RIG) would show. The colour varies by `var` in large soft
    patches; dust lightens upward-facing surfaces and takes their gloss."""
    t = NT(name)
    off = (seed * 3.1, seed * 1.7, seed * 2.3)
    big = t.noise(mottle_scale, detail=5.0, rough=0.6, distortion=0.4, offset=off)
    k = t.math("ADD", t.math("MULTIPLY", t.math("SUBTRACT", big, 0.5), 2.0 * var), 1.0)
    col = t.mix_rgb(1.0, t.rgb(color), k, blend="MULTIPLY")
    rgh = rough
    if dust > 0:
        dn = t.noise(25.0, detail=4.0, rough=0.7, offset=off)
        d = t.math("MULTIPLY", t.math("MULTIPLY", t.math("POWER", t.facing_up(), 2.0), dust),
                   t.math("ADD", 0.5, t.math("MULTIPLY", dn, 0.8)), clamp=True)
        col = t.mix_rgb(d, col, t.rgb(c709(0.32, 0.31, 0.29)))
        rgh = t.mix_f(d, rough, 0.9)
    p = t.principled(**{"Base Color": col, "Roughness": rgh, "Specular IOR Level": spec})
    if bevel:
        t.link(t.bevel(bevel), p.inputs["Normal"])
    return t.surface(p.outputs[0])


def mat_sign_face(name, mask_path, mottle_path, stain_path):
    """Face of the sign: a red coat with the letters left open, on a pale translucent sheet. The red has
    paled unevenly, more in the middle of the sign than at its ends (the mottle map): where it has it is more
    orange and lighter. It is stained lighter and darker (the stain map), the letters a quarter as much. A thin
    layer of dust lies on the face (SIGN_DUST) and pales it from every side, a little more at a slant: the two
    reference frames, which look at it from below and from the right, both show the red washed out with neutral
    grey. Lit from behind the coat is evenly red: what has paled is its surface.
    The coat mirrors (SIGN_GLOSS). In reference frame 1 the red field brightens from its upper to its lower
    edge, in six bands from 0.050 to 0.100 in G and from 0.258 to 0.327 in R (display-linear), while the letters
    brighten by 7 % and frame 2 has the field level from top to bottom. That is the image of the long lamp which
    the painted frames below the sign mirror in the same frame (LAMP_SIGN_FACE): along the face it runs as it
    does on the bottom member of the frame of the sign, and it fades out towards the upper edge. At its lower
    edge the red coat shows 0.63 of what that member shows and the open sheet of the letters 0.19. With it the
    six bands read 0.98 to 1.03 of frame 1 in G, 0.97 to 1.04 in R, and the letters 0.99 to 1.02 in G. The lobe
    is narrow: frame 2 and the front view, which look 14 and 30 degrees past the lamp, get nothing from it."""
    t = NT(name)
    m = t.image(mask_path).outputs["Color"]
    pale = t.image(mottle_path).outputs["Color"]
    stain = t.math("MULTIPLY", t.image(stain_path).outputs["Color"], 2.0)
    fine = t.noise(350.0, detail=3.0)
    # the sheet where the letters leave it open: reference frame 1 has the letters at sRGB (160, 149, 133)
    sheet = t.rgb(c709(0.885, 0.71, 0.595))
    # the red and the orange it pales towards. Reference frame 1, the field between the letters D and N sorted
    # by its green share: sRGB (143, 48, 38) at G/R 0.10, (150, 70, 54) at 0.20, (156, 86, 66) at 0.29 and
    # (155, 97, 72) at 0.37; the map, which stays below 0.85, reaches the last at about 0.8. Those colours hold
    # what the coat mirrors as well. The orange of the paint itself is set with the image of the long lamp in
    # place, on thirteen cells of 2.4 units along the field (G, render / film). While a wide weak mirror lobe
    # brought the key into both frames it was (0.86, 0.34, 0.19): the zone around E and F read 1.00 of frame 1
    # and 1.32 to 1.44 of frame 2, the field right of it 0.72 to 0.78 and 0.90 to 0.94, the whole field 0.89
    # and 1.16. A sixth less green and blue under the narrow lobe gives 1.07 to 1.10 and 1.12 to 1.20 in the
    # zone, 0.86 to 0.91 and 0.78 to 0.82 right of it, and 0.99 and 1.00 over the whole field.
    # Frame 2 has the whole face, letters and red, paler and darker than frame 1 has it: its colours are those
    # of the model mixed 28 % towards their own luminance, at 0.85 of the level (five bands of red and of
    # letters then agree within 13 % in every channel, where frame 1 agrees within 6 % as it is). No red
    # gives that in one frame and not in the other; frame 1 decided the colour.
    red_r = t.mix_rgb(pale, t.rgb(c709(0.745, 0.008, 0.003)), t.rgb(c709(0.86, 0.285, 0.159)))
    refl = t.mix_rgb(1.0, t.mix_rgb(m, red_r, sheet), t.mix_f(t.math("MULTIPLY", m, 0.75), stain, 1.0),
                     blend="MULTIPLY")
    trans = t.mix_rgb(m, t.rgb(c709(0.60, 0.030, 0.022)), t.rgb(c709(0.80, 0.74, 0.64)))
    nrm = t.bump(fine, strength=0.15, distance=0.0002)
    body = t.mix_shader(0.15, t.diffuse(refl, normal=nrm), t.translucent(trans, normal=nrm))
    # share of the dust in what the eye sees: 1 - exp(-SIGN_DUST / cos of the angle of view)
    lw = t.n("ShaderNodeLayerWeight")
    lw.inputs["Blend"].default_value = 0.5                       # Facing: 1 - cos
    cos = t.math("MAXIMUM", t.math("SUBTRACT", 1.0, lw.outputs["Facing"]), 0.05)
    dust = t.math("SUBTRACT", 1.0, t.math("EXPONENT", t.math("DIVIDE", -SIGN_DUST, cos)))
    dusty = t.mix_shader(dust, body, t.diffuse(t.rgb(c709(0.50, 0.48, 0.45))))       # a neutral grey (inferred)
    # What the face mirrors (SIGN_GLOSS): a share of what a clear coat would, in a narrow lobe without the long
    # tail of the usual one, which would bring in the key from ten degrees off.
    sh = t.mix_shader(t.math("MULTIPLY", t.fresnel(1.49), t.mix_f(m, SIGN_GLOSS[0], SIGN_GLOSS[1])), dusty,
                      t.glossy((1, 1, 1, 1), SIGN_GLOSS[2], distribution="BECKMANN"))
    return t.surface(sh)


def mat_wall(name, color, tone=1.0, seed=0.0, grid=(0.0, 0.0), grime=0.0):
    """Painted perforated sheet. The paint is matt to satin and has aged unevenly at every scale from half a unit
    to some fifteen units, without a direction, with dark stains about two units across and a few light scuffs;
    where it is darker it is also duller. Along every column of slot clusters (`grid`: board X, Y of one
    cluster) it is grimy over the width of a cluster, from the top of the sheet to its bottom: darker by `grime`
    than between two columns, one column more than the next, which shows as upright bands at their pitch. The
    sheet is pressed in around every cluster, which shows under raking light as dimples; it is slightly wavy
    and has fine level creases beside the clusters. `tone` scales the paint: a number, or (y0, g0, y1, g1) for
    a tone that changes between two heights (board Y)."""
    t = NT(name)
    off = (seed * 1.9, seed * 0.7, seed * 1.3)
    base = t.rgb(color)
    sep = t.n("ShaderNodeSeparateXYZ")
    t.link(t.coords(), sep.inputs[0])
    xb = t.math("MULTIPLY", sep.outputs["X"], 1.0 / S)                    # board X, Y of the point
    yb = t.math("MULTIPLY", sep.outputs["Z"], -1.0 / S)
    mottle = t.noise(3.0, detail=6.0, rough=0.85, distortion=0.3, offset=off)
    stain = t.ramp(t.noise(22.0, detail=3.0, rough=0.7, distortion=0.2, offset=(off[1] + 3.1, off[2] + 1.7, off[0])),
                   0.60, 0.67)
    scuff = t.ramp(t.noise(45.0, detail=1.0, rough=0.5, offset=(off[2], off[0] + 5.0, off[1])), 0.70, 0.76)
    fine = t.noise(40.0, detail=2.0, rough=0.7, offset=off)
    k = t.math("ADD", t.math("MULTIPLY", t.math("SUBTRACT", mottle, 0.5), 1.30), 1.0)
    k = t.math("MULTIPLY", k, t.math("ADD", t.math("MULTIPLY", t.math("SUBTRACT", fine, 0.5), 1.20), 1.0))
    k = t.math("MULTIPLY", k, t.math("SUBTRACT", 1.0, t.math("MULTIPLY", stain, 0.32)))
    k = t.math("MULTIPLY", k, t.math("ADD", 1.0, t.math("MULTIPLY", scuff, 0.25)))
    if isinstance(tone, tuple):
        y0, g0, y1, g1 = tone
        ko = t.mix_f(t.ramp(yb, y0, y1), g0, g1)
    else:
        ko = t.val(float(tone))
    # distance of the point from the nearest cluster, along X and along Y
    du = t.math("MULTIPLY", t.math("SUBTRACT", t.math("FRACT", t.math(
        "ADD", t.math("MULTIPLY", t.math("SUBTRACT", xb, grid[0]), 1.0 / SLOT_PITCH[0]), 0.5)), 0.5), SLOT_PITCH[0])
    dv = t.math("MULTIPLY", t.math("SUBTRACT", t.math("FRACT", t.math(
        "ADD", t.math("MULTIPLY", t.math("SUBTRACT", yb, grid[1]), 1.0 / SLOT_PITCH[1]), 0.5)), 0.5), SLOT_PITCH[1])
    # grime: 1 along a column (1.1 wide, fading out over 0.4 on both sides), less its mean over the pitch, so
    # that the sheet as a whole keeps its tone. A column has it from the top of the sheet to its bottom; one
    # column has more of it than the next (0.8 to 1.2 times), which changes slowly along the column
    streak = t.math("SUBTRACT", 1.0 - 1.5 / SLOT_PITCH[0], t.ramp(t.math("ABSOLUTE", du), 0.55, 0.95))
    uneven = t.noise(16.0, detail=0.0, offset=(off[1] + 7.3, off[2] + 0.37, off[0] + 2.9), stretch=(1.0, 0.0, 0.04))
    dirt = t.math("MULTIPLY", t.math("MULTIPLY", streak, grime), t.math("ADD", 0.6, t.math("MULTIPLY", uneven, 0.8)))
    k = t.math("MULTIPLY", k, t.math("SUBTRACT", 1.0, dirt))
    col = t.mix_rgb(1.0, base, t.math("MULTIPLY", k, ko), blend="MULTIPLY")
    # relief: 0 where the sheet is pressed in (an ellipse around each cluster, joined along a column), 1 between
    rho = t.math("SQRT", t.math("ADD", t.math("POWER", t.math("MULTIPLY", du, 1.0 / 0.95), 2.0),
                                t.math("POWER", t.math("MULTIPLY", dv, 1.0 / 0.55), 2.0)))
    press = t.math("ADD", t.math("MULTIPLY", t.ramp(rho, 0.85, 1.35), 0.6),
                   t.math("MULTIPLY", t.ramp(t.math("ABSOLUTE", du), 0.75, 1.15), 0.4))
    wave = t.noise(6.0, detail=1.0, rough=0.5, distortion=0.3, offset=off)
    crease = t.math("MULTIPLY", t.noise(230.0, detail=2.0, rough=0.5, offset=off, stretch=(0.10, 1.0, 1.0)),
                    t.math("SUBTRACT", 1.0, t.ramp(t.math("ABSOLUTE", dv), 0.30, 0.70)))
    peel = t.noise(420.0, detail=2.0, rough=0.5, stretch=(0.35, 1.0, 1.0))
    nrm = t.bump(press, strength=1.0, distance=WALL_PRESS * S, normal=t.bevel(0.0006, samples=2))
    nrm = t.bump(wave, strength=1.0, distance=0.0010, normal=nrm)
    nrm = t.bump(crease, strength=1.0, distance=0.00004, normal=nrm)
    nrm = t.bump(peel, strength=0.18, distance=0.00015, normal=nrm)
    up = t.facing_up()
    dustn = t.noise(20.0, detail=4.0, rough=0.7)
    d = t.math("MULTIPLY", t.math("POWER", up, 2.0), t.math("ADD", 0.15, t.math("MULTIPLY", dustn, 0.4)), clamp=True)
    col = t.mix_rgb(d, col, t.rgb(c709(0.30, 0.30, 0.28)))
    rgh = t.math("ADD", t.math("SUBTRACT", 0.62, t.math("MULTIPLY", t.math("SUBTRACT", mottle, 0.5), 0.30)),
                 t.math("SUBTRACT", t.math("MULTIPLY", stain, 0.15), t.math("MULTIPLY", scuff, 0.08)), clamp=True)
    p = t.principled(**{"Base Color": col, "Roughness": rgh, "Normal": nrm, "Specular IOR Level": 0.35})
    return t.surface(p.outputs[0])


def mat_rim(name, color, rough, spec, where=(0.0, 0.0, 0.0), upright=False):
    """Satin paint of the rims of the sheets, dulled in places: `rough` and `spec` are (dull, clean). Most of a
    rim has nearly the clean sheen; the dull stretches are some six units long. That wear, and half of the
    unevenness of the tone, change along the rim (`upright`: along board Y, otherwise along X) and, slowly,
    across it: the two rims of a channel have them at the same places, two channels do not. `where` is the
    place in the noise that this shared pattern is taken from. Below that scale every rim has aged on its
    own: the strength of its sheen changes in patches about a unit long (RIM_OWN), its tone in patches
    nearly two units long, and it has scuffs half a unit long. Dust on what faces up."""
    t = NT(name)
    # object X is board X, object Z is minus board Y
    along = (0.2, 0.0, 1.0) if upright else (1.0, 0.0, 0.2)
    clean = t.ramp(t.noise(8.0, detail=2.0, rough=0.5, distortion=0.6, offset=where, stretch=along), 0.30, 0.60)
    scuff = t.noise(110.0, detail=2.0, rough=0.6, offset=(where[1], where[2], where[0]))
    clean = t.math("ADD", clean, t.math("MULTIPLY", t.math("SUBTRACT", scuff, 0.5), 0.8), clamp=True)
    # Every rim is an object of its own: a number that differs from object to object, as the fourth coordinate
    # of a noise, gives every rim a pattern of its own.
    rim = t.math("MULTIPLY", t.n("ShaderNodeObjectInfo").outputs["Random"], 100.0)

    def own(scale, detail, w):
        mp = t.n("ShaderNodeMapping")
        mp.inputs["Scale"].default_value = along
        t.link(t.coords(), mp.inputs["Vector"])
        node = t.n("ShaderNodeTexNoise", noise_dimensions="4D")
        t.link(mp.outputs[0], node.inputs["Vector"])
        t.link(t.math("ADD", rim, w), node.inputs["W"])
        node.inputs["Scale"].default_value = scale
        node.inputs["Detail"].default_value = detail
        node.inputs["Roughness"].default_value = 0.6
        return node.outputs[0]

    shared = t.noise(10.0, detail=1.0, offset=(where[2], where[0], where[1]), stretch=along)
    tone = t.math("ADD", t.math("MULTIPLY", shared, 0.30), t.math("MULTIPLY", own(30.0, 3.0, 0.0), 0.30))
    col = t.mix_rgb(1.0, t.rgb(color), t.math("ADD", 0.70, tone), blend="MULTIPLY")
    sheen = t.math("ADD", 1.0, t.math("MULTIPLY", t.math("SUBTRACT", own(45.0, 2.0, 37.0), 0.5), RIM_OWN))
    d = t.math("MULTIPLY", t.math("POWER", t.facing_up(), 2.0), 0.4, clamp=True)
    col = t.mix_rgb(d, col, t.rgb(c709(0.32, 0.31, 0.29)))
    rgh = t.mix_f(d, t.mix_f(clean, rough[0], rough[1]), 0.9)
    p = t.principled(**{"Base Color": col, "Roughness": rgh, "Normal": t.bevel(0.0006),
                        "Specular IOR Level": t.math("MULTIPLY", t.mix_f(clean, spec[0], spec[1]), sheen)})
    return t.surface(p.outputs[0])


# ------------------------------------------------------------------------------------------- scene parts
def cell_centre(i):
    return (CELLS[i][0] + CELLS[i][1]) / 2


def window_rect(i):
    c = cell_centre(i)
    return (c - WIN_W / 2, WIN_Y0, c + WIN_W / 2, WIN_Y1)


def planar_uv(x0, y0, x1, y1):
    return lambda v: ((v[0] - x0) / (x1 - x0), 1.0 - (v[1] - y0) / (y1 - y0))


def build_unit(sc, M, cfg):
    X0, X1, Y0, Y1 = L.UNIT_X0, L.UNIT_X1, L.UNIT_Y0, L.UNIT_Y1
    wins = [window_rect(i) for i in range(4)]
    labels = [(cell_centre(i) - LABEL_W / 2, LABEL_Y0, cell_centre(i) + LABEL_W / 2, LABEL_Y1) for i in range(4)]
    # Front skin: a band of dark paint from the top strip down to the labels, the face below it with the
    # openings of the four windows, behind every label sheet an opening for the light of its lamp, and a
    # square opening for the well of every indicator lamp (half width LAMP_WELL[0]; its corners, 0.82 from
    # the axis, lie under the ring).
    e = 0.12
    plate_with_holes(sc, "unit_skin_top", (X0, Y0, X1, LABEL_Y0), [], Z_SKIN, Z_SKIN + SKIN_T, M["paint_dark"])
    plate_with_holes(sc, "unit_skin", (X0, LABEL_Y0, X1, Y1),
                     wins + [(x0 + e, y0 + e, x1 - e, y1 - e) for x0, y0, x1, y1 in labels] +
                     [(lx - w, ly - w, lx + w, ly + w) for (lx, ly), w in
                      ((L.LAMPS[lid], LAMP_SIZE.get(lid, 1.0) * LAMP_WELL[0]) for lid in L.LAMPS)],
                     Z_SKIN, Z_SKIN + SKIN_T, M["paint_cell"])
    # shell (top, bottom, sides, back)
    t = 0.12
    zb = Z_SKIN + SKIN_T
    box(sc, "unit_top", X0, X1, Y0, Y0 + t, zb, Z_BODY, M["paint_body"])
    box(sc, "unit_bottom", X0, X1, Y1 - t, Y1, zb, Z_BODY, M["paint_body"])
    box(sc, "unit_left", X0, X0 + t, Y0, Y1, zb, Z_BODY, M["paint_body"])
    box(sc, "unit_right", X1 - t, X1, Y0, Y1, zb, Z_BODY, M["paint_body"])
    box(sc, "unit_back", X0, X1, Y0, Y1, Z_BODY - t, Z_BODY, M["paint_body"])
    # Strip along the top; below it the strips between the modules and at both ends, the end strips down to the
    # lower edge of the unit; between them the lip along the bottom. Each is one sheet whose paint has worn off
    # in places: off the lower edge of the top strip, off the strips between the modules (down to two thirds of
    # their height), off both ends of the left end strip, off the right end strip below the labels and off the
    # lip under DAYS and SECONDS.
    box(sc, "unit_trim_t", X0, X1, Y0, TOP_STRIP_Y1, Z_FRONT, Z_SKIN, M["trim_top"])
    for k, rx in enumerate(RAIL_X):
        box(sc, f"unit_rail_{k}", rx - RAIL_W / 2, rx + RAIL_W / 2, TOP_STRIP_Y1, LIP_Y0, Z_FRONT, Z_SKIN,
            M[f"rail_{k}"])
    box(sc, "unit_trim_l", X0, X0 + TRIM_W, TOP_STRIP_Y1, Y1, Z_FRONT, Z_SKIN, M["trim_left"])
    box(sc, "unit_trim_r", X1 - TRIM_W, X1, TOP_STRIP_Y1, Y1, Z_FRONT, Z_SKIN, M["trim_right"])
    box(sc, "unit_lip", X0 + TRIM_W, X1 - TRIM_W, LIP_Y0, Y1, Z_FRONT - 0.04, Z_SKIN, M["lip"])
    screws = [(rx, ry, Z_FRONT) for rx in RAIL_X + [X0 + TRIM_W / 2, X1 - TRIM_W / 2] for ry in SCREW_Y]
    screws += [(x, (LIP_Y0 + Y1) / 2, Z_FRONT - 0.04) for x in SCREWS_LIP]
    screws += [(x, SCREWS_PANE[1], Z_GLASS) for x in SCREWS_PANE[0]]
    screws += [(x, y, Z_SKIN) for x, y in SCREWS_FACE]
    lamps = []
    for i in range(4):
        cx = cell_centre(i)
        c0, c1 = CELLS[i]
        wx0, wy0, wx1, wy1 = wins[i]
        # label: a black sheet with translucent letters on the face; behind it a light box with a tubular lamp
        lx0, ly0, lx1, ly1 = labels[i]
        quad(sc, f"label_{CELL_NAMES[i]}", lx0, lx1, ly0, ly1, Z_SKIN - 0.01, M[f"label_{CELL_NAMES[i]}"],
             uvs=planar_uv(lx0, ly0, lx1, ly1))
        open_box(sc, f"label_box_{i}", lx0 - 0.2, lx1 + 0.2, ly0 - 0.2, ly1 + 0.2, zb - 0.02, LABEL_BOX_Z, M["label_box"])
        lamps.append(cylinder_x((ly0 + ly1) / 2 + LABEL_LAMP[2], LABEL_LAMP[1], cx + LABEL_LAMP_X[i][0], cx + LABEL_LAMP_X[i][1],
                                LABEL_LAMP[0]))
        # window: smoked sheet, cavity
        quad(sc, f"glass_{i}", wx0 - 0.1, wx1 + 0.1, wy0 - 0.1, wy1 + 0.1, Z_GLASS, M["glass"])
        open_box(sc, f"cavity_{i}", wx0 - 0.4, wx1 + 0.4, wy0 - 0.4, wy1 + 0.4, Z_GLASS + 0.02, Z_CAV, M["cavity"])
        # digit modules
        for d in (0, 1):
            k = 2 * i + d
            dx = L.digit_x(k)
            box(sc, f"module_{k}", dx + MOD_X0, dx + MOD_X1, MOD_Y0, MOD_Y1, Z_FACE, Z_CAV, M["module"])
        # lower access panel (hours, minutes)
        if i in (1, 2):
            box(sc, f"access_{i}", c0 + ACCESS_DX, c1 - ACCESS_DX, ACCESS_Y0, ACCESS_Y1, Z_SKIN - ACCESS_T, Z_SKIN,
                M["paint_cell2"])
    ob = merged(sc, "label_lamps", lamps, M["emit_label"])
    ob.lightgroup = emitter_group("label")
    att = ob.data.attributes.new(name="gain", type="FLOAT", domain="POINT")
    att.data.foreach_set("value", [g for (v, f), g in zip(lamps, LABEL_GAIN) for _ in v])
    # maker's print on the minutes access panel: a clear film that carries only the ink
    quad(sc, "nameplate", NAMEPLATE[0], NAMEPLATE[2], NAMEPLATE[1], NAMEPLATE[3], Z_SKIN - ACCESS_T - 0.005, M["nameplate"],
         uvs=planar_uv(*NAMEPLATE))
    # indicator lamps: a flat black ring round a well in the skin, the coloured body at the bottom of the well, a
    # dome of clear glass over it; a screw on either side of the DAYS lamps
    (ring_r, ring_t), (well_r, well_d) = LAMP_RING, LAMP_WELL[:2]
    zf = Z_SKIN - ring_t
    glass = [(r, zf - h) for r, h in lamp_section()]
    for lid, (lx, ly) in L.LAMPS.items():
        k = LAMP_SIZE.get(lid, 1.0)
        parts = [lathe(lx, ly, [(k * well_r, zf), (k * ring_r, zf), (k * ring_r, Z_SKIN)], seg=48)]
        set_smooth_by_angle(merged(sc, f"lamp_bezel_{lid}", parts, M["lamp_bezel"], smooth=False))
        base = lathe(lx, ly, [(0.0, zf + well_d), (k * well_r, zf + well_d)], seg=48)
        merged(sc, f"lamp_base_{lid}", [base], M[f"lens_base_{lid}"], smooth=False)
        wall = lathe(lx, ly, [(k * well_r, zf + well_d), (k * well_r, zf)], seg=48)
        merged(sc, f"lamp_wall_{lid}", [wall], M[f"lens_wall_{lid}"])
        ob = merged(sc, f"lamp_lens_{lid}", [lathe(lx, ly, [(k * r, z) for r, z in glass], seg=48)], M[f"lens_{lid}"])
        set_smooth_by_angle(ob, 25.0)
        ob.lightgroup = emitter_group(f"lamp.{lid}")
        if lid.startswith("days"):
            screws += [(lx + sx, ly, Z_SKIN) for sx in (-1.35, 1.35)]
    parts = [dome_verts(x, y, z, SCREW_R, SCREW_R * 0.55, seg=12, rings=4) for (x, y, z) in screws]
    merged(sc, "unit_screws", parts, M["screw"])


def build_leds(sc, M, cfg):
    rng = np.random.default_rng(20261)
    for k in range(L.N_DIGITS):
        dx = L.digit_x(k)
        for g in L.LED_GROUPS:
            parts, gains = [], []
            for (c, r) in L.GROUP_DOTS[g]:
                v, f = dome_verts(dx + c, float(r), Z_FACE, LED_R, LED_R, seg=24, rings=8, skirt=0.0)
                parts.append((v, f))
                gains.append((len(v), float(np.clip(1.0 + 0.06 * rng.standard_normal(), 0.85, 1.15))))
            eid = f"led.{k}.{g}"
            ob = merged(sc, f"led_{k}_{g}", parts, M[f"emit_{eid}"])
            ob.lightgroup = emitter_group(eid)
            att = ob.data.attributes.new(name="gain", type="FLOAT", domain="POINT")
            vals = []
            for n, gval in gains:
                vals += [gval] * n
            att.data.foreach_set("value", vals)


def build_sign(sc, M, cfg):
    x0, y0, x1, y1 = SIGN_X0, SIGN_Y0, SIGN_X1, SIGN_Y1
    w = SIGN_FRAME_W
    frame(sc, "sign_frame", (x0, y0, x1, y1), w, SIGN_ZF, SIGN_ZF + 0.35, M["olive_sign"])
    quad(sc, "sign_face", x0 + w - 0.05, x1 - w + 0.05, y0 + w - 0.05, y1 - w + 0.05, SIGN_FACE_Z,
         M["sign_face"], uvs=planar_uv(x0, y0, x1, y1))
    # light box
    t = 0.1
    zf = SIGN_ZF + 0.35
    box(sc, "sign_box_top", x0, x1, y0, y0 + t, zf, SIGN_ZB, M["box_dark"])
    box(sc, "sign_box_bot", x0, x1, y1 - t, y1, zf, SIGN_ZB, M["box_dark"])
    box(sc, "sign_box_l", x0, x0 + t, y0, y1, zf, SIGN_ZB, M["box_dark"])
    box(sc, "sign_box_r", x1 - t, x1, y0, y1, zf, SIGN_ZB, M["box_dark"])
    box(sc, "sign_box_back", x0, x1, y0, y1, SIGN_ZB - t, SIGN_ZB, M["box_dark"])
    open_box(sc, "sign_box_liner", x0 + t + 0.01, x1 - t - 0.01, y0 + t + 0.01, y1 - t - 0.01, SIGN_ZF + 0.21,
             SIGN_ZB - t - 0.01, M["lightbox"])
    parts = [cylinder_x(yy, 1.35, x0 + 1.6, x1 - 1.6, 0.33) for yy in (y0 + 2.0, y1 - 2.0)]
    ob = merged(sc, "sign_tubes", parts, M["emit_sign"])
    ob.lightgroup = emitter_group("sign")
    # open frame between the sign and the number panels, in the paint of the panel frames; the wall shows
    # through its two bays
    fw = STAND_W
    plate_with_holes(sc, "sign_stand", (x0, STAND_Y0, x1, STAND_Y1),
                     [(x0 + fw, STAND_Y0 + fw, STAND_POST[0], STAND_BAY_Y1),
                      (STAND_POST[1], STAND_Y0 + fw, x1 - fw, STAND_BAY_Y1)],
                     PANEL_ZF, PANEL_ZF + 0.4, M["olive"])


# Twelve lamps behind each numeral, 2 P behind the face (inferred: the frames show no lamp). Their four rows
# reach from behind the upper bar of the numeral to behind its lower bar: reference frame 1 has the lit 3 even
# from top to bottom, its upper bar 8 % under the rest (here 5 %) and its lower bar 2 %.
BULB_DX, BULB_DY = (-3.7, 0.0, 3.7), (-4.8, -1.47, 1.87, 5.2)


def panel_frame_rect(i):
    """Outline of the frame of number panel i: the rectangle of its box (layout.panel_rect), wider on both sides by
    what the pitch leaves beside the joint (PANEL_JOINT)."""
    x0, y0, x1, y1 = L.panel_rect(i)
    e = (L.PANEL_PITCH - L.PANEL_W - PANEL_JOINT) / 2
    return (x0 - e, y0, x1 + e, y1)


def build_panels(sc, M, cfg):
    w = PANEL_FRAME_W
    for i, n in enumerate(L.LEVELS):
        x0, y0, x1, y1 = L.panel_rect(i)
        fx0, _, fx1, _ = panel_frame_rect(i)
        frame(sc, f"panel_frame_{n}", (fx0, y0, fx1, y1), w, PANEL_ZF, PANEL_ZF + 0.4, M["olive"])
        zp = PANEL_ZF + FACE_STEP
        inner = (fx0 + w - 0.05, y0 + w - 0.05, fx1 - w + 0.05, y1 - w + 0.05)
        pieces = [[(x0 + px, y0 + py) for px, py in poly] for poly in glyphs.GLYPHS[n]]
        plate_with_inserts(sc, f"panel_face_{n}", inner, pieces, zp, M["panel_face"], M["panel_numeral"])
        t = 0.1
        zf = PANEL_ZF + 0.4
        box(sc, f"panel_top_{n}", x0, x1, y0, y0 + t, zf, PANEL_ZB, M["box_dark"])
        box(sc, f"panel_bot_{n}", x0, x1, y1 - t, y1, zf, PANEL_ZB, M["box_dark"])
        box(sc, f"panel_l_{n}", x0, x0 + t, y0, y1, zf, PANEL_ZB, M["box_dark"])
        box(sc, f"panel_r_{n}", x1 - t, x1, y0, y1, zf, PANEL_ZB, M["box_dark"])
        box(sc, f"panel_back_{n}", x0, x1, y0, y1, PANEL_ZB - t, PANEL_ZB, M["box_dark"])
        open_box(sc, f"panel_liner_{n}", x0 + t + 0.01, x1 - t - 0.01, y0 + t + 0.01, y1 - t - 0.01,
                 zp + 0.04, PANEL_ZB - t - 0.01, M["lightbox"])
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        eid = f"level.{n}"
        # The lamps behind the face. They are emitting meshes, not point lights: when the key was shuttered
        # with light linking, Cycles weighted point lights wrongly (measured: 1.7 times too bright on the
        # linked objects), while meshes were not affected. Nothing is linked any more (the shutters are masks
        # in the lamps' own shaders, see RIG); the meshes stay. bake.py checks the sum for every emitter.
        parts = [dome_verts(cx + dx, cy + dy, 2.25 + 0.35, 0.35, 0.35, seg=12, rings=5)
                 for dx in BULB_DX for dy in BULB_DY]
        ob = merged(sc, f"bulbs_{n}", parts, M[f"emit_{eid}"], smooth=True)
        ob.lightgroup = emitter_group(eid)
        if i:
            # The joint to the left neighbour: a strip in the paint of the frames, set back between them. The key
            # and the long lamp are shuttered to the frames, so the strip has the wash and the light of the room.
            box(sc, f"panel_joint_{n}", fx0 - PANEL_JOINT, fx0, y0, y1, PANEL_ZF + PANEL_JOINT_STEP, PANEL_ZF + 0.4,
                M["olive"])


def build_supports(sc, M, cfg):
    """The unit hangs on two tubes that come down the wall, pass through it and end on top of the outer number
    panels (in both reference frames they run on above the unit and vanish behind the panels). Where a tube
    leaves the unit a flat block twice its width lies under the unit; the frames show no collar above the unit
    or at the panels."""
    parts = []
    y_end = L.panel_rect(0)[1]
    w, d, h = POLE_BLOCK
    for px in POLES_X:
        parts.append(cylinder_y(px, POLE_Z, -70.0, L.UNIT_Y0, POLE_R))
        parts.append(cylinder_y(px, POLE_Z, L.UNIT_Y1, y_end, POLE_R))
        box(sc, f"pole_block_{px}", px - w / 2, px + w / 2, L.UNIT_Y1, L.UNIT_Y1 + h, POLE_Z + POLE_R - d,
            POLE_Z + POLE_R, M["pole"])
    ob = merged(sc, "poles", parts, M["pole"], smooth=False)
    set_smooth_by_angle(ob, 40)
    # cross member behind the number panels and standoffs to the wall
    box(sc, "panel_bar", -0.5, 66.2, 30.0, 31.6, PANEL_ZB, PANEL_ZB + 0.5, M["paint_body"])
    for px in (4.6, 61.9, 19.2, 53.5):
        box(sc, f"standoff_{px}", px - 0.5, px + 0.5, 30.3, 31.3, PANEL_ZB + 0.5, wall_z(30.8) + 0.2, M["paint_body"])
    for px in (10.0, 56.0):
        box(sc, f"unit_standoff_{px}", px - 0.6, px + 0.6, 3.0, 4.2, Z_BODY, wall_z(3.6) + 0.2, M["paint_body"])
    for px in (22.0, 44.0):
        box(sc, f"sign_standoff_{px}", px - 0.5, px + 0.5, 16.0, 17.0, SIGN_ZB, wall_z(16.5) + 0.2, M["paint_body"])


def perforated_sheet(rect, z0, z1, pitch, clear, margin=0.45, arc=3):
    """Sheet with clusters of 2 x 2 short slots with round ends (`arc` segments to a quarter circle), as many as
    fit with `margin` to the edges of `clear` (the part of the sheet that shows inside its rim), centred in it.
    Returns verts, faces (a list of index arrays: quads, triangles) and the centre of the first cluster."""
    x0, y0, x1, y1 = rect
    px, py = pitch
    sw, gap, sh, vg = SLOT_SIZE
    r = sh / 2
    cw, ch = 2 * sw + gap, 2 * sh + vg
    cx0, cy0, cx1, cy1 = clear
    ncx = max(int((cx1 - cx0 - 2 * margin - cw) // px) + 1, 0)
    ncy = max(int((cy1 - cy0 - 2 * margin - ch) // py) + 1, 0)
    ox = (cx0 + cx1) / 2 - (ncx - 1) * px / 2
    oy = (cy0 + cy1) / 2 - (ncy - 1) * py / 2
    # Grid lines. Every slot gives four in X (its ends and the ends of its straight part) and three in Y (top,
    # middle, bottom), so that a round end is four cells of r x r, each with a quarter circle cut out of it.
    sx = np.array([-gap / 2 - sw, -gap / 2 - sw + r, -gap / 2 - r, -gap / 2, gap / 2, gap / 2 + r, gap / 2 + sw - r,
                   gap / 2 + sw])
    sy = np.array([-vg / 2 - sh, -vg / 2 - r, -vg / 2, vg / 2, vg / 2 + r, vg / 2 + sh])
    xs = np.concatenate([[x0], (ox + px * np.arange(ncx)[:, None] + sx[None, :]).ravel(), [x1]])
    ys = np.concatenate([[y0], (oy + py * np.arange(ncy)[:, None] + sy[None, :]).ravel(), [y1]])
    nx, ny = len(xs), len(ys)
    # kind of a cell along X: 0 solid, 1 round end whose centre is on its right line, 2 straight part, 3 round end
    # whose centre is on its left line; along Y: 0 solid, 1 upper half of a slot, 2 lower half
    tx = np.zeros(nx - 1, np.int8)
    ty = np.zeros(ny - 1, np.int8)
    for k, kind in ((0, 1), (1, 2), (2, 3), (4, 1), (5, 2), (6, 3)):
        tx[1 + k + 8 * np.arange(ncx)] = kind
    for k, kind in ((0, 1), (1, 2), (3, 1), (4, 2)):
        ty[1 + k + 6 * np.arange(ncy)] = kind
    X, Y = np.meshgrid(xs, ys)                                # (ny, nx)
    grid_verts = np.concatenate([np.stack([X.ravel(), Y.ravel(), np.full(X.size, z)], 1) for z in (z0, z1)])
    ii, jj = np.meshgrid(np.arange(nx - 1), np.arange(ny - 1))
    TX, TY = tx[ii], ty[jj]

    def vid(i, j, k):
        return k * nx * ny + j * nx + i
    quads, tris = [], []
    I, J = ii[(TX == 0) | (TY == 0)], jj[(TX == 0) | (TY == 0)]
    quads.append(np.stack([vid(I, J, 0), vid(I, J + 1, 0), vid(I + 1, J + 1, 0), vid(I + 1, J, 0)], 1))
    # walls of the straight parts
    I, J = ii[(TX == 2) & (TY == 1)], jj[(TX == 2) & (TY == 1)]
    quads.append(np.stack([vid(I, J, 0), vid(I, J, 1), vid(I + 1, J, 1), vid(I + 1, J, 0)], 1))
    I, J = ii[(TX == 2) & (TY == 2)], jj[(TX == 2) & (TY == 2)]
    quads.append(np.stack([vid(I + 1, J + 1, 0), vid(I + 1, J + 1, 1), vid(I, J + 1, 1), vid(I, J + 1, 0)], 1))
    # round ends: a fan from the outer corner of the cell to the arc, and the wall of the arc
    cap = ((TX == 1) | (TX == 3)) & (TY > 0)
    I, J = ii[cap], jj[cap]
    left, upper = tx[I] == 1, ty[J] == 1
    ic, io = np.where(left, I + 1, I), np.where(left, I, I + 1)          # grid column of the centre, of the outside
    jc, jo = np.where(upper, J + 1, J), np.where(upper, J, J + 1)
    sgx, sgy = np.where(left, -1.0, 1.0), np.where(upper, -1.0, 1.0)
    n_cap = len(I)
    phi = (math.pi / 2) * np.arange(1, arc) / arc
    ax = xs[ic][:, None] + sgx[:, None] * r * np.sin(phi)[None, :]
    ay = ys[jc][:, None] + sgy[:, None] * r * np.cos(phi)[None, :]
    arc_verts = np.concatenate([np.stack([ax.ravel(), ay.ravel(), np.full(ax.size, z)], 1) for z in (z0, z1)])
    seq = []
    for k in (0, 1):
        mid = 2 * nx * ny + k * n_cap * (arc - 1) + np.arange(n_cap * (arc - 1)).reshape(n_cap, arc - 1)
        seq.append(np.concatenate([vid(ic, jo, k)[:, None], mid, vid(io, jc, k)[:, None]], 1))
    flip = (sgx * sgy > 0)[:, None]
    corner = vid(io, jo, 0)[:, None]
    for m in range(arc):
        a0, a1, b0, b1 = seq[0][:, m:m + 1], seq[0][:, m + 1:m + 2], seq[1][:, m:m + 1], seq[1][:, m + 1:m + 2]
        tris.append(np.concatenate([corner, np.where(flip, a1, a0), np.where(flip, a0, a1)], 1))
        quads.append(np.concatenate([np.where(flip, a1, a0), np.where(flip, b1, b0), np.where(flip, b0, b1),
                                     np.where(flip, a0, a1)], 1))
    return np.concatenate([grid_verts, arc_verts]), [np.concatenate(quads), np.concatenate(tris)], (ox, oy)


def _np_mesh(sc, name, verts, faces, mat):
    """Flat-shaded mesh from arrays: `faces` is a list of index arrays, one row per face."""
    me = bpy.data.meshes.new(name)
    v = np.asarray(verts, dtype=np.float64)
    co = np.stack([v[:, 0] * S, v[:, 2] * S, -v[:, 1] * S], 1)
    faces = [np.asarray(f, dtype=np.int32) for f in faces if len(f)]
    loops = np.concatenate([f.ravel() for f in faces])
    total = np.concatenate([np.full(len(f), f.shape[1], dtype=np.int32) for f in faces])
    me.vertices.add(len(co))
    me.vertices.foreach_set("co", co.ravel())
    me.loops.add(len(loops))
    me.loops.foreach_set("vertex_index", loops)
    me.polygons.add(len(total))
    me.polygons.foreach_set("loop_start", (np.cumsum(total) - total).astype(np.int32))
    me.polygons.foreach_set("loop_total", total)
    me.update(calc_edges=True)
    me.validate()
    me.polygons.foreach_set("use_smooth", np.zeros(len(total), dtype=bool))  # flat: new meshes default to smooth
    me.update()
    ob = bpy.data.objects.new(name, me)
    me.materials.append(mat)
    sc.link(ob)
    return ob


def _bolt_head(cx, cy, z0, seg=24):
    """Bolt head of a clamp plate on the plane Z = z0: a stud, flat on top, its edge rounded with the
    radius WALL_BOLT_EDGE. Returns verts, faces."""
    e = WALL_BOLT_EDGE
    flat = WALL_BOLT_R - e
    # radius and height above the plate, from the middle of the top to the foot; the ring just inside the edge
    # of the top keeps the top flat when the head is shaded smooth
    prof = [(flat - 0.02, WALL_BOLT_H), (flat, WALL_BOLT_H)]
    prof += [(flat + e * math.sin(a), WALL_BOLT_H - e * (1.0 - math.cos(a)))
             for a in (math.pi * i / 12 for i in range(1, 6))]
    prof += [(WALL_BOLT_R, WALL_BOLT_H - e), (WALL_BOLT_R, 0.0)]
    verts = [(cx, cy, z0 - WALL_BOLT_H)]
    for rr, hh in prof:
        verts += [(cx + rr * math.cos(2 * math.pi * s / seg), cy + rr * math.sin(2 * math.pi * s / seg), z0 - hh)
                  for s in range(seg)]
    faces = [(0, 1 + (s + 1) % seg, 1 + s) for s in range(seg)]
    for i in range(len(prof) - 1):
        b0, b1 = 1 + i * seg, 1 + (i + 1) * seg
        faces += [(b0 + s, b0 + (s + 1) % seg, b1 + (s + 1) % seg, b1 + s) for s in range(seg)]
    return verts, faces


def build_wall(sc, M, cfg):
    """Built upright in the plane Z = WALL_Z and then leaned about the line Y = WALL_PIVOT_Y."""
    obs = []
    n = 0
    z_rim = WALL_Z - WALL_RIM_Z
    z_band = z_rim + WALL_BAND
    for r, ((y0, y1), cols, tones, grimes) in enumerate(zip(wall_rows(), WALL_COLS, WALL_TONE, WALL_GRIME)):
        for (x0, x1), tone, grime in zip(cols, tones, grimes):
            v, f, grid = perforated_sheet((x0 + RIM_W * 0.5, y0 + RIM_W * 0.5, x1 - RIM_W * 0.5, y1 - RIM_W * 0.5),
                                          WALL_Z, WALL_Z + 0.08, SLOT_PITCH,
                                          (x0 + RIM_W, y0 + RIM_W, x1 - RIM_W, y1 - RIM_W))
            obs.append(_np_mesh(sc, f"wall_sheet_{n}", v, f,
                                mat_wall(f"wall_{n}", c709(*WALL_RGB), tone, seed=n, grid=grid, grime=grime)))
            for side, (xa, xb, ya, yb) in (("t", (x0, x1, y0, y0 + RIM_W)), ("b", (x0, x1, y1 - RIM_W, y1)),
                                           ("l", (x0, x0 + RIM_W, y0 + RIM_W, y1 - RIM_W)),
                                           ("r", (x1 - RIM_W, x1, y0 + RIM_W, y1 - RIM_W))):
                obs.append(box(sc, f"wall_rim_{n}{side}", xa, xb, ya, yb, z_rim, z_band + 0.05,
                               M["wall_rim" if side in "tb" else "wall_rim_up"]))
            n += 1
        # the band between neighbours, from the middle of one upright rim to the middle of the next
        for i, ((_, xa), (xb, _)) in enumerate(zip(cols, cols[1:])):
            obs.append(box(sc, f"wall_band_{r}_{i}", xa - RIM_W / 2, xb + RIM_W / 2, y0 + RIM_W / 2, y1 - RIM_W / 2,
                           z_band, z_band + 0.1, M["wall_band"]))
    obs.append(box(sc, "wall_back", -70, 140, -70, 100, WALL_Z + 1.4, WALL_Z + 1.6, M["wall_back"]))
    plates = []
    for k, ry in enumerate(WALL_RAILS_Y):
        # the band between two rows, from the middle of the upper rim to the middle of the lower one
        obs.append(box(sc, f"wall_band_{k}", -70, 140, ry - WALL_RAIL_SEP[k] / 2, ry + WALL_RAIL_SEP[k] / 2,
                       z_band, z_band + 0.1, M["wall_band"]))
        h = WALL_RAIL_SEP[k] / 2 + RIM_W / 2 + 0.5
        plates += [(bx - WALL_PLATE_W[k] / 2, bx + WALL_PLATE_W[k] / 2, ry - h, ry + h) for bx in WALL_BRACKETS[k]]
    plates += [(sx - sl / 2, sx + sl / 2, sy - sw / 2, sy + sw / 2) for sx, sy, sl, sw in WALL_SEAM_PLATES]
    # clamp plates lie on the rims; a round bolt head in the middle of each, painted over with its plate
    bolts = []
    for i, (xa, xb, ya, yb) in enumerate(plates):
        obs.append(box(sc, f"wbracket_{i}", xa, xb, ya, yb, z_rim - 0.20, z_rim, M["bracket"]))
        bolts.append(_bolt_head((xa + xb) / 2, (ya + yb) / 2, z_rim - 0.20))
    obs.append(merged(sc, "wbolts", bolts, M["wall_bolt"]))
    for bx in WALL_CAPS_X:
        obs.append(box(sc, f"wall_cap_{bx}", bx - 1.6, bx + 1.6, WALL_CAPS_Y - 0.15, WALL_CAPS_Y + 0.15,
                       z_rim - 0.12, z_rim, M["wall_rim"]))
    piv = Vector(P3(0.0, WALL_PIVOT_Y, WALL_Z))
    lean = Matrix.Translation(piv) @ Matrix.Rotation(math.atan(WALL_LEAN), 4, "X") @ Matrix.Translation(-piv)
    for ob in obs:
        ob.matrix_world = lean
    # what stands at both ends of the wall (outside the plate, seen in the reference views only)
    for name, xa, xb in (("pilaster_l", -75.0, -31.5), ("pilaster_r", 101.1, 140.0)):
        box(sc, name, xa, xb, -70, 100, wall_z(-70.0) - 3.0, wall_z(100.0) + 2.0, M["pilaster"])


def _aim(target, az, el, dist):
    """Position at `dist` from `target`, `az` degrees to the right of the board normal and `el` degrees above."""
    a, e = math.radians(az), math.radians(el)
    return (target[0] + dist * math.sin(a) * math.cos(e), target[1] - dist * math.sin(e),
            target[2] - dist * math.cos(a) * math.cos(e))


# The room light (docs/SPEC.md, "Light, colour and materials", says what the reference frames constrain and
# what is a choice).
# key  : two lamps at the same place, in front of the board, 8 degrees to the left and 27 degrees up; the frames
#        give that direction (within two degrees) three times over (the shadows on the unit, the shadow of the
#        unit and of the number panels on the wall, the shadows of the two tubes). `key_pool` is shuttered to
#        the board: it lights the unit, the sign, what lies inside the frames of the number panels and the two
#        tubes between the unit and the panels, and nothing of the wall (KEY_MASK). `wall_wash` lights the wall, and
#        what hangs in front of it, below a soft slanted border (WASH_MASK).
#        The shutters are a mask in the light's own shader: every ray of the lamp is tested where it crosses
#        the plane of the opening. Cycles' light linking would do the same but, as measured here, it then
#        weights the other lamps wrongly on the linked objects (1.6 times too bright), which would break the
#        linearity the bake relies on.
#        The painted frames of the lower assembly (the frames of the number panels and the joints between
#        them, the open frame under the sign) take the light of these two lamps from `key_frames` and
#        `wash_frames`: the same lamps once more, shuttered to those members, which light them and are not
#        mirrored in them (FRAME_KEY, FRAME_WASH; the openings of each pair are complementary, so the light on
#        matt paint is what one lamp gives). The coat of these frames is glossy, and for the camera of frame 1
#        the mirror image of the key lies 10 units below the number panels, its rim 2 units below their lowest
#        members. Mirrored in the coat, the key and the wash put 0.21 to 0.26 and 0.05 to 0.08 (scene-linear)
#        on the lowest member of panel 4 and 0.09 to 0.17 on the lower ends of the uprights beside it, five to
#        ten times what the paint gives (a render with both lamps mirrored); frame 1 has no such glow, the
#        lowest members of panels 5 and 4 read 0.022 to 0.045 (display-linear) there.
#        A lamp is kept out of the mirror images by hiding its object from glossy rays, and out of the light on
#        matt surfaces by hiding it from diffuse rays. (Cycles takes no notice of the Specular and Diffuse
#        factors of a light: a test plane of roughness 0.15 under an area lamp reads 0.748 with either factor
#        at 1 or at 0. Hidden from glossy rays the lamp leaves 0.088 on it and hidden from diffuse rays 0.672,
#        which is the whole less the 0.012 that the grey world of the test adds to both.)
# lamp : `long_lamp` is what the glossy coat of those frames and the face of the sign mirror in frame 1, and
#        nothing in frame 2 or from the front (LAMP_* below says what the frame shows of it and what is
#        inferred). It is mirrored only: hidden from diffuse rays. It belongs to room.key like the other lamps
#        in front of the board.
# fill : `fill_room` is the blue-green light of the room itself, seen from the wall as a glowing dome (world
#        shader): dark above the eye line, bright below it, where the consoles and screens are. It is both the
#        ambient light and what the glass and the glossy panel faces mirror.
KEY_DIR = (-8.0, 27.0, 340.0)             # azimuth right of the board normal, elevation, distance
LAMP_DIR = (-2.15, 36.2, 340.0)           # the same for the long lamp, from the top of the middle number panel
RIG = {
    "key_pool": dict(emitter="room.key", kind="SPOT", target=(33.0, 12.0, 0.0),
                     loc=_aim((33.0, 12.0, 0.0), *KEY_DIR), radius=20.0, cone=40.0, blend=0.9, rel=1.0,
                     color="key_color", mask="board"),
    "wall_wash": dict(emitter="room.key", kind="SPOT", target=(33.0, 12.0, 0.0),
                      loc=_aim((33.0, 12.0, 0.0), *KEY_DIR), radius=13.0, cone=60.0, blend=0.3, rel=0.288,
                      color="wash_color", mask="wash"),
    "long_lamp": dict(emitter="room.key", kind="AREA", target=(33.0, 25.3, 0.2),
                      loc=_aim((33.0, 25.3, 0.2), *LAMP_DIR), size=(184.0, 70.0), rel=0.363,
                      color="lamp_color", mask="lamp", diffuse=False),
}
# The two copies follow their lamps: a build option that moves, resizes or scales `key_pool` or `wall_wash`
# (`rig`, `rig_gain`) acts on the copy as well (all but `mask` and `mirror`, which make it the copy), and
# `mask_key: False`, which opens the key to everything, leaves `key_frames` out (the frames would have the key
# twice).
RIG["key_frames"] = dict(RIG["key_pool"], mask="frame_key", mirror=False, same="key_pool")
RIG["wash_frames"] = dict(RIG["wall_wash"], mask="frame_wash", mirror=False, same="wall_wash")
# Shutter openings: (x0, y0, x1, y1, z) or (x0, y0, x1, y1, z, options) in board units. The ray of every light
# sample is tested where it crosses the plane Z = z (with "lean": the wall plane, wall_z); a ray that passes an
# opening lights everything along it, so an opening for a part follows the silhouette of that part. Openings
# combine by maximum. Options: "edge" half width of the soft border (default: the `edge` given to light_mask),
# "skew" dY/dX of the rectangle's horizontal edges (the options below then see Y - skew X), "spot" (x, y, sx,
# sy, a) or a list of them: Gaussian patches, each adding a times the level at its centre, "gain": a factor on
# the whole opening, "profile_x" and "profile_y" ((coordinate, factor), ...): a factor that runs linearly
# between the given points and stays constant outside them, "cut": the rectangle is no opening but a shade, it
# takes the light away from every opening it overlaps, "only": the rectangle is no opening but a window, the
# lamp passes its openings only where it also passes one of its windows, "hole": rectangles (x0, y0, x1, y1)
# that are left out of this opening, shade or window.
# The build option `key_mask` or `wash_mask` (same form, lists allowed) replaces a mask for one render, and
# `masks` (name of the mask in RIG -> list) any of them. The masks of the two frame copies (`frame_key`,
# `frame_wash`) are the complements of KEY_MASK and WASH_MASK on the painted frames and do not follow a
# replaced mask: whoever replaces one gives the other through `masks`.
#
# Run of the key along Y over the unit and the sign (reference frame 1), as a factor on the level of the lamp.
# The face of the unit is one paint from the labels down: beside the windows it brightens downwards by 1.75
# between Y -1.5 and 8.5 (display-linear 0.0137 to 0.0240) and turns from the blue of the room (B/G 1.22) to
# neutral (1.04), so it is the lamp that changes and not the paint; frame 2, lit otherwise, has the opposite
# run on the same face. Solved for the key on eleven heights of that face: 0.63 at Y -1, 0.95 at 4, 1.25 at 8,
# 1.11 at 9; the lip needs 0.9 to 1. Above the windows the slope goes on to the top edge of the unit, which
# the colour of the bare metal shows: in frame 1 the strips between the modules turn from R/G 0.94, B/G 0.86 at
# Y 2.5 to 0.86 and 0.90 at the upper edge of the windows, 0.78 and 1.11 half way up the labels and 0.74 and
# 1.17 at their top, and the strip along the top reads 0.75 and 1.24, the blue of the room. Under a key that
# stays at 0.65 above the windows the same metal reads 0.94 and 0.97 at every height (three quarters of its
# light is the key); under the slope continued it reads 0.80 and 1.11 at the top of the strips and 0.76 and
# 1.18 on the strip along the top, and the metal needs one tone from top to bottom (0.87 to 1.15 on the strips,
# where the level key asked for half tone beside the labels). On the sign the letters brighten by 6 % over its
# upper third and are level below; they need 0.88 at Y 14.7 and 0.95 from 16 on, the red field a quarter less,
# and the run lies 7 % under the letters.
KEY_RUN = ((-8.0, 0.16), (-1.0, 0.65), (8.0, 1.28), (10.4, 1.0), (13.15, 0.80), (16.5, 0.88))
# Run of the key along X over the unit. In frame 1 the face under the windows is darker at both ends of the
# unit than further in, at the same height and on the same paint: left of X -1.9 it reads 0.74 of the strip
# next to it (X 1.4 to 3.6) and 0.67 of the face at X 6 to 13; right of X 62.3 it reads 0.80 falling to 0.70
# of the face at X 52 to 59. Frame 2 has neither step (1.03 of the next strip at the left end, 1.02 to 0.92
# at the right), so it is the light. The key alone has to fall further than the face reads, because the room
# and the wash light the ends too. Left of the DAYS window it falls on: under a key that stays level from
# X -2 the face there reads 1.30 of frame 1 at the upper edge of the window, 1.16 half way down and 1.08 at the
# lip, and the end strip beside it, another paint, 1.33, 1.06 and 1.08. So the key is lower at the very end
# and lower still towards the upper left corner of the window band (KEY_CORNER: X, Y, half widths and depth of
# a soft patch).
KEY_ENDS = ((-3.6, 0.53), (-2.0, 0.62), (2.5, 0.88), (10.0, 1.0), (59.5, 1.0), (62.5, 0.74), (69.0, 0.66))
KEY_CORNER = (-4.6, -2.0, 2.2, 3.0, -0.18)
# Run of the key along Y over the two tubes, one run for each tube (left, right). Frame 1, mean over the width
# of the tube (display-linear x 1000) in bands of two units from Y 10.6 down: left tube 13.2, 20.2, 20.8, 20.5,
# 20.8, 21.2, right tube 16.1, 21.8, 24.3, 24.5, 25.3, 28.8. A tube is at its full level two to three units
# under the unit and level from there on; only the right tube gains another eighth over its last two units (its
# lit streak too, 37.3 to 41.8; the gain sits at Y 20.9 to 22.4, where a rim of the wall passes behind the
# tube in that frame). Frame 2 agrees on the run (left 20.8 to 19.3 from Y 12.6 to 20.6, right 23.4 to 21.1).
# Above the unit, in the light of the room alone, the tube reads like the sheets, which fixes its paint.
# The key that gives these means was solved twice by half units: first from a render with the lamps apart, as
# (film - tube without key) / (tube under the whole key - tube without key), then corrected on a render with
# that run. Left tube 0.30 at Y 11.4, 0.38 at 11.9, 0.49 at 12.4, 0.63 at 12.9, 0.84 at 13.4, 0.93 at 13.9
# and 0.9 to 1.05 below; right tube 0.37 at Y 11.9 and 12.4, 0.47 at 12.9, 0.63 at 13.4, 0.81 at 13.9, 0.85 at
# 14.4 to 14.9, 0.95 to 1.07 from 15.4 to 20.7. These heights are on the plane of the axes, where the opening
# is tested: a ray of the lamp that meets the front of a tube crosses it a quarter unit lower, and down to
# Y 11.4 on that plane the tube stands in the shadow of the unit. The rise of the right tube over its last two
# units is set for the mean of the band from Y 20.6 to 22.6; half a unit above and below that gain the tube
# then reads 6 to 8 % over frame 1. The first run of this key was solved on the peak of the lit streak and rose
# until Y 19: the means then read 0.70 and 0.79 of frame 1 from Y 12.6 to 16.6 on the left tube and 0.88 and
# 0.91 on the right. At the lower end the right tube reads 1.36 times the left in frame 1; under equal key it
# reads 1.1 to 1.2 times (the wash is brighter there).
KEY_TUBES = (((11.4, 0.30), (12.4, 0.48), (13.4, 0.84), (14.0, 0.96)),
             ((12.4, 0.36), (14.0, 0.83), (15.4, 0.97), (20.4, 1.05), (21.4, 1.30)))
# The members of the open frame under the sign, in the paint of the panel frames, are lighter than those in
# frame 2, where the coat mirrors no lamp: 0.018 on average (display-linear: top member 0.014, left upright
# 0.013, post 0.019, right upright 0.0205, lower member 0.023) against 0.013 on the members of the frames of
# panels 4 to 2 under them (0.0155 on their top members), and 1.87 times the black faces under them where the
# panel members read 1.34 to 1.47 times theirs. Both lie at the black floor of the film, which stretches
# ratios; the key on the open frame is set for members 1.2 times those of the panel frames (1.80 times the
# faces), the lower end of what the film gives. The 1.42 before was read in frame 1, where the brightness of
# these members is the image of the long lamp.
KEY_STAND = 1.5
# The faces of the number panels: solved like the face of the unit, the unlit numerals need the key at 1.25
# (5), 0.97 (4) and 1.22 (1) and the black faces at 0.96, 1.15 and 1.16. No run along the row. Panel 2 needs
# 1.6 on both and is left out: there it is the face that is lighter.
KEY_PANELS = 1.1
KEY_EDGE_TUBE = 0.04                      # soft border of the openings of the tubes, inside their silhouette
MASK_EDGE = 0.03                          # soft border of every other opening (half width)


def stand_members():
    """Front faces of the members of the open frame under the sign and its two bays: lists of (x0, y0, x1, y1)."""
    x0, x1, y0, y1, yb, w = SIGN_X0, SIGN_X1, STAND_Y0, STAND_Y1, STAND_BAY_Y1, STAND_W
    members = [(x0, y0, x1, y0 + w), (x0, yb, x1, y1), (x0, y0, x0 + w, y1), (x1 - w, y0, x1, y1),
               (STAND_POST[0], y0, STAND_POST[1], y1)]
    bays = [(x0 + w, y0 + w, STAND_POST[0], yb), (STAND_POST[1], y0 + w, x1 - w, yb)]
    return members, bays


def panel_inner_rect(i):
    """What lies inside the frame of number panel i, less the soft border of a shutter (MASK_EDGE): the part of
    the panel that `key_pool` and `wall_wash` light themselves."""
    x0, y0, x1, y1 = panel_frame_rect(i)
    w = PANEL_FRAME_W + MASK_EDGE
    return (x0 + w, y0 + w, x1 - w, y1 - w)


# The key: one opening on the front of every part. The number panels: on what lies inside their frames; the
# frames themselves, which stand out sideways over the boxes, and the members of the open frame under the sign
# take the key from `key_frames` (FRAME_KEY: the same openings as one lamp would have, less what lies inside
# the frames of the panels). The joints between the panels get no key. The tubes are lit between the unit and
# the number panels (in frame 1 a tube is 2.6 to 5.5 times as bright there as the wall beside it, and as dark
# as the sheets above the unit); seen from the lamp a tube is as wide on the plane of its axis as it is thick,
# and the openings stay inside that. The flat blocks under the unit lie in its shadow and get no opening.
KEY_MASK = [(L.UNIT_X0, L.UNIT_Y0, L.UNIT_X1, L.UNIT_Y1, Z_FRONT,
             dict(profile_y=KEY_RUN, profile_x=KEY_ENDS, spot=KEY_CORNER)),
            (SIGN_X0, SIGN_Y0, SIGN_X1, SIGN_Y1, SIGN_ZF, dict(profile_y=KEY_RUN))] + \
           [(*panel_inner_rect(_i), PANEL_ZF, dict(gain=KEY_PANELS)) for _i in range(len(L.LEVELS))] + \
           [(_x - POLE_R + KEY_EDGE_TUBE, L.UNIT_Y1, _x + POLE_R - KEY_EDGE_TUBE, L.PANEL_Y0, POLE_Z,
             dict(profile_y=_run, edge=KEY_EDGE_TUBE))
            for _x, _run in zip(POLES_X, KEY_TUBES)]
FRAME_KEY = [(*_r, PANEL_ZF, dict(gain=KEY_STAND)) for _r in stand_members()[0]] + \
            [(*panel_frame_rect(_i), PANEL_ZF, dict(gain=KEY_PANELS, hole=[panel_inner_rect(_i)]))
             for _i in range(len(L.LEVELS))]


def frame_regions(bays=True, **opt):
    """Where the painted frames take the wash from `wash_frames`, as rectangles for light_mask with the options
    `opt`: the open frame under the sign (without its two bays, or all of it), the frames of the number panels
    without what lies inside them, and the joints between the panels on their own plane."""
    out = [(SIGN_X0, STAND_Y0, SIGN_X1, STAND_Y1, PANEL_ZF, dict(opt, hole=stand_members()[1] if bays else []))]
    for i in range(len(L.LEVELS)):
        x0, y0, x1, y1 = panel_frame_rect(i)
        out.append((x0, y0, x1, y1, PANEL_ZF, dict(opt, hole=[panel_inner_rect(i)])))
        if i:
            out.append((x0 - PANEL_JOINT, y0, x0, y1, PANEL_ZF + PANEL_JOINT_STEP, dict(opt)))
    return out


# The wash: everything below a soft border on the wall plane that rises to the right (Y = 14.5 - 0.0218 X is
# where the pool is full). Needed wash on cells of the wall in frame 1, as a share of the level in the pool:
# left of the board 0.06 at Y 7, 0.18 at 9, 0.26 at 11, 0.45 at 13 and full from 15 on, right of it 0.1 at 9,
# 0.4 at 11, 0.8 at 13; hence a border with a long foot. The pool is 1.15 to 1.2 times as bright right of the
# board as left of it. Around the sign it is brighter still: on the sheet under the unit frame 1 reads 0.017
# to 0.018 (display-linear) within some 8 units of the sign on both sides, 0.015 to 0.013 from the right tube
# to the right end of the unit, and 0.010 in the pool left of the left tube and right of X 75 (still 1.2 times
# the pool at X 75 down to Y 28): a narrow patch on either side of the sign and a wide one right of it.
# Through the two bays of the frame under the sign the wash would light the wall behind them, which the front
# view sees as a lit band; reference frame 2 shows the wall behind the bays dark and even, so they are shaded.
# The patches beside the sign would reach the two ends of its face as well (a fifth more wash at the left end
# of the red field, a sixth at the right), which frame 1 does not ask for: with them the ends read 1.07 and
# 1.09, without 1.02 and 1.05. WASH_SIGN is the share of the wash that is left out over the sign, along X.
WASH_SIGN = ((16.6, 0.28), (18.25, 0.17), (20.0, 0.065), (22.5, 0.0), (46.0, 0.0), (47.0, 0.09), (48.5, 0.19),
             (49.4, 0.24))
# The painted frames take the wash from `wash_frames`: `wall_wash` is shaded on them (on the whole open frame,
# which shades its bays as before) and `wash_frames` passes the same pool through windows on them (FRAME_WASH).
_WASH_POOL = (-600.0, -600.0, 700.0, 600.0, WALL_Z,
              dict(lean=True, skew=-0.0218, profile_y=((6.0, 0.0), (11.5, 0.25), (14.5, 1.0)),
                   profile_x=((-12.0, 1.0), (72.0, 1.17)),
                   spot=((64.0, 16.3, 8.0, 9.0, 0.75), (52.0, 16.3, 3.0, 9.0, 0.75), (14.0, 16.3, 3.0, 9.0, 0.75))))
_WASH_SIGN = (SIGN_X0, SIGN_Y0, SIGN_X1, SIGN_Y1, SIGN_ZF, dict(cut=True, profile_x=WASH_SIGN))
WASH_MASK = [_WASH_POOL] + frame_regions(bays=False, cut=True) + [_WASH_SIGN]
FRAME_WASH = [_WASH_POOL] + frame_regions(only=True) + [_WASH_SIGN]

# The long lamp. Frame 1 shows the painted frames of the lower assembly two to nine times as bright as their
# paint (0.016 to 0.018, display-linear): the top members of panels 4 to 2 read 0.06 to 0.17, their uprights
# 0.16 at the top and 0.05 at the bottom, the members of the open frame under the sign 0.06 (left upright) to
# 0.15 and the bottom member of the frame of the sign 0.105 to 0.14, while panel 5 and the right end of panel 1
# stay at 0.02 to 0.05. The bright members are warm (R/G 0.88 to 0.96, B/G 0.62 to 0.75). Frame 2 has nothing
# of it (members 1.3 to 1.9 times the black faces), so it is a mirror image in the coat: of something long and
# bright above the camera of frame 1, which looks up at the board from below.
# Inferred: what that is. Here it is an area lamp in the mirror direction of that camera (LAMP_DIR, 36 degrees
# up), large enough (30 by 12 degrees) for every member to find it there: the mirror rays of frame 1, from the
# sign down to the lowest members, meet its plane inside the rectangle (up to 79 of 92 units sideways and 25 of
# 35 upwards), those of frame 2 pass 14 degrees or more beside it and those of the front view 30 degrees below.
# What the members show is not one picture of a lamp: the image jumps from one frame to the next (in the top
# cells of neighbouring uprights 0.161 on panel 4 and 0.143 on panel 3, 0.115 and 0.092 between panels 3 and
# 2, 0.047 and 0.036 between 5 and 4), as it does in plates that are not exactly in one plane. So every member
# carries its piece of the image as a factor along its length (LAMP_*), solved at 144 stations on the panel
# frames and the open frame and 18 on the frame of the sign: windows 0.2 units wide on the centre line of a
# member, every 2 units along the panel frames and 3 along the open frame. The film's members lie up to 0.56
# units from the model's and are read where they lie.
# Strength: the brightest station (top member of panel 3, X 29 to 31) reads 0.168. Less the paint that is
# 0.149 scene-linear, which the coat (reflectance 0.044 at 36 degrees) gives for a radiance of 3.4; `rel` is
# that radiance per unit of room.key. Colour: solved from the hue of the bright members; the wash is within
# 4 % of it.
# The lamp is mirrored only (hidden from diffuse rays). As the image shows it, the bright part of the real lamp
# is 12 to 17 degrees long and 4 to 5 high (depending on how far away it is) at two thirds of that radiance:
# it adds 3 to 6 % to the irradiance of the key on a member (0.93), light that the fitted key, wash and dome
# already hold. The rectangle here is a carrier for the image, seven times that solid angle; its diffuse part
# would add up to 30 % of the key on the brightest members.
LAMP_EDGE = 0.015                         # soft border of its openings
# Face of the sign: along X and along Y (see mat_sign_face). Frame of the sign: along its top member, along its
# bottom member, down its right member; the left one shows nothing of the lamp. The top member: 0.031 to 0.049
# in the frame with the red of the face bleeding over it (R/G 1.3 to 1.7); without that, taken off with the
# colour of the red field, 0.026 to 0.045 where the paint gives 0.027 to 0.030, highest at X 23 to 33, where
# the image is brightest on the members below.
LAMP_SIGN_FACE = dict(profile_x=((18.0, 0.400), (20.0, 0.448), (24.0, 0.678), (28.0, 0.758), (32.0, 0.721),
                                 (36.0, 0.600), (40.0, 0.520), (44.0, 0.624), (46.0, 0.560), (47.2, 0.280),
                                 (48.9, 0.240)),
                      profile_y=((13.9, 0.0), (19.7, 1.0)))
LAMP_SIGN = (((18, 0.000), (20.5, 0.067), (25.5, 0.151), (30.5, 0.173), (35.5, 0.088), (40.5, 0.000)),
             ((17.05, 0.000), (18, 0.380), (20, 0.426), (24, 0.665), (28, 0.745), (32, 0.700), (36, 0.580), (40, 0.492), (44, 0.612), (48, 0.492), (48.9, 0.434)),
             ((14.8, 0.010), (16.4, 0.110), (18, 0.182), (19.5, 0.268)))
# Open frame under the sign: along its top and its bottom member at LAMP_SX, then left upright, post and right
# upright (top, bottom).
LAMP_SX = (19.5, 22.5, 25.5, 28.5, 31.5, 34.5, 37.5, 40.5, 43.5, 46.5)
LAMP_STAND = ((0.564, 0.743, 0.876, 0.909, 0.733, 0.643, 0.549, 0.590, 0.568, 0.607),
              (0.604, 0.764, 0.860, 0.775, 0.707, 0.806, 0.732, 0.673, 0.749, 0.774),
              (0.300, 0.300), (0.673, 0.673), (0.474, 0.619))
# Frames of the number panels 5, 4, 3, 2, 1: along the top and the bottom member at LAMP_PX from the left edge
# of the frame, down the left and the right upright at LAMP_PY. The lowest member of panel 3, which its lit
# numeral lights in the frame, is not measured: it continues the lower ends of its uprights.
LAMP_PX = (1.7, 3.65, 5.6, 7.6, 9.55, 11.55)
LAMP_PY = (26.0, 28.0, 30.0, 32.0, 34.0, 35.95)
LAMP_PANELS = (
    ((0.072, 0.124, 0.159, 0.174, 0.179, 0.210), (0.025, 0.062, 0.080, 0.088, 0.090, 0.090),
     (0.144, 0.122, 0.091, 0.091, 0.074, 0.066), (0.223, 0.202, 0.204, 0.178, 0.173, 0.157)),
    ((0.329, 0.458, 0.633, 0.757, 0.880, 0.839), (0.142, 0.159, 0.173, 0.218, 0.241, 0.240),
     (0.143, 0.138, 0.132, 0.126, 0.101, 0.080), (0.977, 0.777, 0.553, 0.552, 0.377, 0.282)),
    ((0.859, 1.000, 0.991, 0.888, 0.890, 0.754), (0.269, 0.287, 0.305, 0.323, 0.341, 0.358),
     (0.862, 0.711, 0.651, 0.566, 0.475, 0.296), (0.680, 0.652, 0.665, 0.538, 0.483, 0.442)),
    ((0.755, 0.861, 0.923, 0.956, 0.940, 0.834), (0.238, 0.275, 0.294, 0.337, 0.384, 0.331),
     (0.532, 0.478, 0.377, 0.305, 0.281, 0.229), (0.794, 0.627, 0.592, 0.499, 0.439, 0.330)),
    ((0.664, 0.623, 0.512, 0.353, 0.282, 0.188), (0.192, 0.175, 0.168, 0.152, 0.140, 0.126),
     (0.750, 0.575, 0.474, 0.367, 0.279, 0.224), (0.218, 0.239, 0.204, 0.168, 0.159, 0.146)),
)


def lamp_regions():
    """Openings of the long lamp: the face of the sign and, one by one, the members that show its image."""
    def opening(rect, z, **o):
        return (*rect, z, dict(o, edge=LAMP_EDGE))

    x0, y0, x1, y1, w = SIGN_X0, SIGN_Y0, SIGN_X1, SIGN_Y1, SIGN_FRAME_W
    out = [opening((x0 + w, y0 + w, x1 - w, y1 - w), SIGN_FACE_Z, **LAMP_SIGN_FACE),
           opening((x0, y0, x1, y0 + w), SIGN_ZF, profile_x=LAMP_SIGN[0]),
           opening((x0, y1 - w, x1, y1), SIGN_ZF, profile_x=LAMP_SIGN[1]),
           opening((x1 - w, y0, x1, y1), SIGN_ZF, profile_y=LAMP_SIGN[2])]
    top, bottom, left, right, post = stand_members()[0]
    (lt, lb), (pt, pb), (rt, rb) = LAMP_STAND[2:]
    ya, yb = (top[1] + top[3]) / 2, (bottom[1] + bottom[3]) / 2
    xa, xb = (left[0] + left[2]) / 2, (right[0] + right[2]) / 2
    out += [opening(top, PANEL_ZF, profile_x=((xa, lt), *zip(LAMP_SX, LAMP_STAND[0]), (xb, rt))),
            opening(bottom, PANEL_ZF, profile_x=((xa, lb), *zip(LAMP_SX, LAMP_STAND[1]), (xb, rb))),
            opening(left, PANEL_ZF, profile_y=((ya, lt), (yb, lb))),
            opening(right, PANEL_ZF, profile_y=((ya, rt), (yb, rb))),
            opening(post, PANEL_ZF, profile_y=((ya, pt), (yb, pb)))]
    w = PANEL_FRAME_W
    for i, (t, b, l, r) in enumerate(LAMP_PANELS):
        x0, y0, x1, y1 = panel_frame_rect(i)
        xs = [x0 + v for v in LAMP_PX]
        out += [opening((x0, y0, x1, y0 + w), PANEL_ZF, profile_x=((x0 + w / 2, l[0]), *zip(xs, t), (x1 - w / 2, r[0]))),
                opening((x0, y1 - w, x1, y1), PANEL_ZF, profile_x=((x0 + w / 2, l[-1]), *zip(xs, b), (x1 - w / 2, r[-1]))),
                opening((x0, y0, x0 + w, y1), PANEL_ZF, profile_y=tuple(zip(LAMP_PY, l))),
                opening((x1 - w, y0, x1, y1), PANEL_ZF, profile_y=tuple(zip(LAMP_PY, r)))]
    return out


LAMP_MASK = lamp_regions()
MASKS = {"board": KEY_MASK, "wash": WASH_MASK, "frame_key": FRAME_KEY, "frame_wash": FRAME_WASH, "lamp": LAMP_MASK}

# The dome `fill_room`: radiance per unit of room.fill below the eye line, the share left above it, and the
# elevations (degrees above the horizontal, seen from the wall) between which it changes. The front camera
# mirrors elevations of about +2 .. +5 degrees in the windows and -3 .. -7 degrees in the number panels, so
# the windows mirror the dark part and the panels the lower edge of the glow.
DOME_REL = 0.00228
DOME_UP = 0.15
DOME_EL = (4.0, -25.0)


def cal_group(name):
    """Light group used for a rig light when the rig is split for calibration."""
    return "cal." + name


def world_dome(world, color, strength):
    """World shader of `fill_room`: see DOME_*. Directions are Blender world directions (Z up, -Y towards the
    room)."""
    nt = _ensure_nodes(world)
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    t = NT.__new__(NT)
    t.mat, t.nt, t._tc = world, nt, None
    out = nt.nodes.new("ShaderNodeOutputWorld")
    if strength <= 0:
        bg = t.n("ShaderNodeBackground")
        bg.inputs["Color"].default_value = (0, 0, 0, 1)
        bg.inputs["Strength"].default_value = 0.0
        nt.links.new(bg.outputs[0], out.inputs["Surface"])
        return
    tc = t.n("ShaderNodeTexCoord")
    d = tc.outputs["Generated"]
    sep = t.n("ShaderNodeSeparateXYZ")
    t.link(d, sep.inputs[0])
    el = t.math("MULTIPLY", t.math("ARCSINE", sep.outputs["Z"]), 180.0 / math.pi)
    ramp = t.n("ShaderNodeMapRange", interpolation_type="SMOOTHERSTEP")
    t.link(el, ramp.inputs[0])
    ramp.inputs[1].default_value, ramp.inputs[2].default_value = DOME_EL
    ramp.inputs[3].default_value, ramp.inputs[4].default_value = DOME_UP, 1.0
    n1 = t.n("ShaderNodeTexNoise", noise_dimensions="3D")
    t.link(d, n1.inputs["Vector"])
    n1.inputs["Scale"].default_value = 3.2
    n1.inputs["Detail"].default_value = 2.0
    n1.inputs["Roughness"].default_value = 0.45
    n1.inputs["Distortion"].default_value = 0.5
    cloud = t.math("ADD", 0.55, t.math("MULTIPLY", t.ramp(n1.outputs["Fac"], 0.30, 0.72), 0.75))
    room = t.math("GREATER_THAN", t.math("MULTIPLY", sep.outputs["Y"], -1.0), 0.0)      # nothing behind the wall
    st = t.math("MULTIPLY", t.math("MULTIPLY", t.math("MULTIPLY", ramp.outputs[0], cloud), room), strength)
    bg = t.n("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (*color, 1.0)
    t.link(st, bg.inputs["Strength"])
    nt.links.new(bg.outputs[0], out.inputs["Surface"])


def light_mask(li, rects, edge=MASK_EDGE):
    """Give the lamp `li` shutters: its emission is the factor of the opening of `rects` that the ray crosses
    (1 for a plain opening, see KEY_MASK for the options) and 0 elsewhere. The test uses the point on the lamp
    and the ray direction of every light sample, so the cut does not depend on the size of the lamp."""
    nt = _ensure_nodes(li)
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    t = NT.__new__(NT)
    t.mat, t.nt, t._tc = li, nt, None
    g = t.n("ShaderNodeNewGeometry")
    sp, si = t.n("ShaderNodeSeparateXYZ"), t.n("ShaderNodeSeparateXYZ")
    t.link(g.outputs["Position"], sp.inputs[0])
    t.link(g.outputs["Incoming"], si.inputs[0])
    total = shade = keep = None
    planes = {}
    for r in rects:
        x0, y0, x1, y1, z = r[:5]
        o = r[5] if len(r) > 5 else {}
        lean = WALL_LEAN if o.get("lean") else 0.0
        key = (z, lean)
        if key not in planes:
            # Board Z is Blender Y, board Y is minus Blender Z. The ray P + k I meets the plane
            # Z = z + lean (Y - WALL_PIVOT_Y) where  P.y + k I.y = S (z - lean Y0) - lean (P.z + k I.z).
            num = t.math("SUBTRACT", t.math("SUBTRACT", (z - lean * WALL_PIVOT_Y) * S,
                                            t.math("MULTIPLY", sp.outputs["Z"], lean)), sp.outputs["Y"])
            den = t.math("ADD", si.outputs["Y"], t.math("MULTIPLY", si.outputs["Z"], lean))
            k = t.math("DIVIDE", num, den)
            bx = t.math("DIVIDE", t.math("ADD", sp.outputs["X"], t.math("MULTIPLY", k, si.outputs["X"])), S)
            by = t.math("DIVIDE", t.math("ADD", sp.outputs["Z"], t.math("MULTIPLY", k, si.outputs["Z"])), -S)
            planes[key] = (bx, by)
        bx, by = planes[key]
        if o.get("skew"):
            by = t.math("SUBTRACT", by, t.math("MULTIPLY", bx, o["skew"]))
        e = o.get("edge", edge)

        def inside(x0, y0, x1, y1):
            f = None
            for v, lo, hi in ((bx, x0, x1), (by, y0, y1)):
                a = t.math("MULTIPLY", t.math("SUBTRACT", v, lo - e), 0.5 / e, clamp=True)
                b = t.math("MULTIPLY", t.math("SUBTRACT", hi + e, v), 0.5 / e, clamp=True)
                ab = t.math("MULTIPLY", a, b)
                f = ab if f is None else t.math("MULTIPLY", f, ab)
            return f

        m = inside(x0, y0, x1, y1)
        for h in o.get("hole", ()):
            m = t.math("MULTIPLY", m, t.math("SUBTRACT", 1.0, inside(*h)))
        if "spot" in o:
            # brighter patches: gain 1 + sum of a exp(-(dx^2 / 2 sx^2 + dy^2 / 2 sy^2))
            spots = o["spot"] if isinstance(o["spot"][0], (tuple, list)) else [o["spot"]]
            f = 1.0
            for cx_, cy_, sx_, sy_, amp in spots:
                dx = t.math("MULTIPLY", t.math("SUBTRACT", bx, cx_), 1.0 / sx_)
                dy = t.math("MULTIPLY", t.math("SUBTRACT", by, cy_), 1.0 / sy_)
                r2 = t.math("ADD", t.math("MULTIPLY", dx, dx), t.math("MULTIPLY", dy, dy))
                f = t.math("ADD", f, t.math("MULTIPLY", t.math("EXPONENT", t.math("MULTIPLY", r2, -0.5)), amp))
            m = t.math("MULTIPLY", m, f)
        for v, key in ((bx, "profile_x"), (by, "profile_y")):
            if key in o:
                pts = [(float(a), float(b)) for a, b in o[key]]
                f = pts[0][1]
                for (a0, g0), (a1, g1) in zip(pts, pts[1:]):
                    f = t.math("ADD", f, t.math("MULTIPLY", t.math("MULTIPLY", t.math("SUBTRACT", v, a0),
                                                                    1.0 / (a1 - a0), clamp=True), g1 - g0))
                m = t.math("MULTIPLY", m, f)
        if "gain" in o:
            m = t.math("MULTIPLY", m, float(o["gain"]))
        if o.get("cut"):
            shade = m if shade is None else t.math("MAXIMUM", shade, m)
        elif o.get("only"):
            keep = m if keep is None else t.math("MAXIMUM", keep, m)
        else:
            total = m if total is None else t.math("MAXIMUM", total, m)
    if shade is not None:
        total = t.math("MULTIPLY", total, t.math("SUBTRACT", 1.0, shade, clamp=True))
    if keep is not None:
        total = t.math("MULTIPLY", total, keep)
    em = t.n("ShaderNodeEmission")
    t.link(total, em.inputs["Strength"])
    out = nt.nodes.new("ShaderNodeOutputLight")
    nt.links.new(em.outputs[0], out.inputs["Surface"])


def build_lights(sc, cfg):
    """Room light, see RIG. With cfg['split_lights'] every rig light renders into its own light group
    ('cal.<name>') at its nominal strength, so that the balance can be fitted to the reference frames."""
    act, val = cfg["active"], cfg["values"]
    split = cfg.get("split_lights", False)
    gain = cfg.get("rig_gain", {})
    for name, r in RIG.items():
        r = dict(r)
        same = r.get("same")                    # a copy of another lamp follows that lamp's options
        if same:
            if r["mask"] == "frame_key" and not cfg.get("mask_key", True):
                continue
            # the copy keeps its own shutter and its own place in the mirror images
            r.update({k: v for k, v in cfg.get("rig", {}).get(same, {}).items() if k not in ("mask", "mirror")})
        r.update(cfg.get("rig", {}).get(name, {}))
        base = val.get(r["emitter"], 0.0) if r["emitter"] in act else 0.0
        energy = base * r["rel"] * gain.get(name, 1.0) * (gain.get(same, 1.0) if same else 1.0)
        if r["kind"] == "SPOT":
            li = bpy.data.lights.new(name, type="SPOT")
            li.spot_size = math.radians(r["cone"])
            li.spot_blend = r["blend"]
            li.shadow_soft_size = r["radius"] * S
            li.energy = energy * 4.0            # a spot's watts are not comparable with an area light's
        else:
            li = bpy.data.lights.new(name, type="AREA")
            li.shape = "RECTANGLE"
            li.size = r["size"][0] * S
            li.size_y = r["size"][1] * S
            li.energy = energy
            if r.get("spread") is not None:
                li.spread = math.radians(r["spread"])
        li.color = cfg[r["color"]]
        ob = bpy.data.objects.new(name, li)
        ob.location = P3(*r["loc"])
        tgt = Vector(P3(*(r["target"] or (L.PLATE_CX, L.PLATE_CY, 0.0))))
        d = tgt - Vector(ob.location)
        ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
        ob.lightgroup = emitter_group(cal_group(name) if split else r["emitter"])
        # a lamp that is not to be mirrored, or that is to be mirrored only (see RIG)
        ob.visible_glossy = r.get("mirror", True)
        ob.visible_diffuse = ob.visible_transmission = r.get("diffuse", True)
        sc.link(ob)
        mask = r.get("mask")
        if mask and (mask != "board" or cfg.get("mask_key", True)):
            light_mask(li, cfg.get({"board": "key_mask", "wash": "wash_mask"}.get(mask, "")) or
                       cfg.get("masks", {}).get(mask) or MASKS[mask])


def add_camera(sc, name, kind):
    cam = bpy.data.cameras.new(name)
    ob = bpy.data.objects.new(name, cam)
    cam.sensor_fit = "HORIZONTAL"
    cam.sensor_width = 36.0
    cam.clip_start = 0.05
    cam.clip_end = 100.0
    if kind == "front":
        c = CAM_FRONT
        ob.location = P3(c["x"], c["y"], -c["dist"])
        ob.rotation_euler = (math.pi / 2, 0.0, 0.0)          # looks along +Y (into the wall), up = +Z
        cam.lens = 18.0 / ((L.PLATE_W_UNITS / 2) / c["dist"])
    else:
        f, rvec, tvec, cx, cy, w, h = kind
        from scipy.spatial.transform import Rotation as Rot
        R = Rot.from_rotvec(rvec).as_matrix()                 # board -> camera (x right, y down, z forward)
        C = -R.T @ np.array(tvec)
        Mb = np.array([[1, 0, 0], [0, 0, 1], [0, -1, 0]], dtype=float)   # board -> blender
        Rwc = Mb @ R.T @ np.diag([1.0, -1.0, -1.0])
        m = Matrix.Identity(4)
        for i in range(3):
            for j in range(3):
                m[i][j] = Rwc[i, j]
        loc = Mb @ C * S
        m[0][3], m[1][3], m[2][3] = loc
        ob.matrix_world = m
        cam.lens = f * 36.0 / w
        # The fit counts pixels from the centre of the first one, so the middle of a picture w by h lies at
        # ((w - 1) / 2, (h - 1) / 2) and the fitted centre (w / 2, h / 2) half a pixel right of and below it.
        # Without the shift every render of a reference frame lies half a pixel up and to the left of the film.
        cam.shift_x = ((w - 1) / 2 - cx) / w
        cam.shift_y = (cy - (h - 1) / 2) / w
    sc.link(ob)
    return ob


DEFAULT_CFG = dict(
    active=None,                       # None = every emitter
    values={},                         # emitter id -> strength (see DEFAULT_VALUES)
    textures=None,
    # Colours are given in the plate's colour space: linear Rec.2020 after a camera white balance of about
    # 3400 K (tungsten film look). A 2700 K filament is then (1.197, 1, 0.653), normalised to luminance 1.
    # The lit numeral is that filament behind its diffuser, fitted to frame 1: slightly greener.
    level_color=(1.116, 0.990, 0.604),
    # LED: chosen so that its sRGB-linear green and blue are equally negative, i.e. it maps to the pure display
    # red hue on sRGB and stays inside Display P3 (x, y = 0.667, 0.330; dominant wavelength about 612 nm)
    led_color=(1.0, 0.0863, 0.0, 1.0),
    key_color=(1.043, 0.969, 0.795),
    fill_color=(0.689, 0.92, 1.285),
    dome=1.0,                          # strength of the room dome relative to DOME_REL
    sign_color=(1.05, 1.0, 0.86, 1.0),
    label_color=(1.197, 1.0, 0.653),   # lamps behind the labels: a 2700 K filament
    label_trans=(0.54, 0.60, 0.565, 1.0),          # letters of the labels: what they let through ...
    label_refl=(0.115, 0.12, 0.135, 1.0),          # ... and what they reflect of the room's light
    # Body of an LED that is off (linear Rec.709). Far from lit LEDs both frames show an unlit dome at 1.01 to
    # 1.06 of the tile around it, with its colour (red 1.02 to 1.04): a nearly clear, pale resin. The dome
    # stands in its own shade from the side, so it needs more than the tile's reflectance to read level with it.
    led_body=(0.82, 0.79, 0.80),
    module_color=(0.60, 0.60, 0.62),   # face of the digit modules (linear Rec.709)
    glass_tint=0.18,                   # straight transmission of the smoked window
    glass_haze=0.18,                   # share of the transmitted light that is scattered (haze of the sheet)
    glass_dust=0.03,                   # share of the surface covered by dust (diffuse, lit by the room)
    wash_color=(0.929, 1.0, 0.737),    # colour of the wall wash
    mask_key=True,                     # key_pool lights the board only (shuttered spot)
    key_mask=None,                     # replaces KEY_MASK (calibration)
    wash_mask=None,                    # replaces WASH_MASK (calibration)
    masks={},                          # name of a mask in RIG -> list that replaces it (calibration)
    lamp_color=(0.942, 1.0, 0.707),    # colour of the long lamp
    split_lights=False,                # calibration: one light group per rig light
    rig_gain={},                       # rig light (or 'fill_room') -> multiplier
    rig={},                            # rig light -> overrides of its RIG entry
)
DEFAULT_VALUES = {
    "room.key": 155.4, "room.fill": 144.1, "led": 4.0, "level": 8.3, "sign": 6.0, "label": 2.16,
    "lamp.days.red": 1.5, "lamp.days.green": 1.5, "lamp.days.blue": 1.5, "lamp.seconds.red": 1.5,
}


def value_of(cfg, eid):
    if cfg["active"] is not None and eid not in cfg["active"]:
        return 0.0
    v = cfg["values"]
    if eid in v:
        return v[eid]
    for key in (eid.split(".")[0],):
        if key in v:
            return v[key]
    return DEFAULT_VALUES.get(eid, DEFAULT_VALUES.get(eid.split(".")[0], 0.0))


def build_scene(**kw):
    cfg = dict(DEFAULT_CFG)
    cfg.update(kw)
    ids = L.emitter_ids()
    if cfg["active"] is None:
        cfg["active"] = set(ids)
    cfg["active"] = set(cfg["active"])
    vals = {eid: value_of(cfg, eid) for eid in ids}
    cfg["values"] = vals
    tex = cfg["textures"]

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.set_working_color_space(working_space="Linear Rec.2020", convert_colors=False)
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    vl = scene.view_layers[0]
    sc = Scene()
    sc.coll = scene.collection
    for eid in ids:
        if eid in cfg["active"]:
            vl.lightgroups.add(name=emitter_group(eid))
    if cfg.get("split_lights"):
        for g in sorted({cal_group(n) for n in RIG} | {"cal.fill_room"}):
            vl.lightgroups.add(name=emitter_group(g))

    M = {}
    # Paint of the face: slate grey. Beside the windows frame 1 has it at linear R/G 0.74 to 0.83 and B/G 1.17 to
    # 1.20, and at B/G 1.34 times the bare strip next to it. The strips carry the same paint, a little darker.
    # The access panels are a little lighter and less blue than the face: in frame 1 they read 1.18 times the
    # face beside the windows, at R/G 0.91 and B/G 1.06 at their ends, away from the glow of the digits; in
    # frame 2 they are 1.04 to 1.2 times lighter than the lower band of the cells without a panel.
    M["paint_cell"] = mat_paint("paint_cell", c709(0.0427, 0.0510, 0.0637), rough=0.80, spec=0.25, var=0.50,
                                wear_scale=40.0, seed=1, smudge=0.30)
    M["paint_cell2"] = mat_paint("paint_cell2", c709(0.0477, 0.0527, 0.0620), rough=0.80, spec=0.25, var=0.30,
                                 wear_scale=40.0, seed=2, smudge=0.25)
    M["paint_body"] = mat_paint("paint_body", c709(0.048, 0.049, 0.051), rough=0.80, spec=0.25, var=0.12, seed=3)
    # Dark paint of the band above the labels, of the top strip and of the top of the right end strip. Frame 1
    # reads it blue-black (sRGB 14, 19, 24, R/G 0.65 and B/G 1.39). Up there two thirds of the light is the blue
    # of the room, and three tenths of what the paint gives back is its sheen, in the colour of that light; so
    # the paint itself is a dark grey with little blue in it (solved from two renders with different paints).
    # The painted part of the top strip reads darker than the band in frame 1 (0.0033 to 0.0045 against 0.0062
    # on the band): `dark_top`.
    dark = c709(0.0255, 0.0300, 0.0335)
    dark_top = (*(0.6 * v for v in dark[:3]), 1.0)
    M["paint_dark"] = mat_paint("paint_dark", dark, rough=0.80, spec=0.25, var=0.30, seed=4, smudge=0.25)
    trim = c709(0.0360, 0.0430, 0.0537)
    # Bare metal of the strips: `tone` along Y is what the strip reads in frame 1 over what the metal gives under
    # the light of the scene, height by height. The strips between the modules (one curve for the three, times
    # the tone of each strip's upper and lower part, RAIL_TONE): one tone within an eighth from the top down to
    # Y 3.5, a little duller half way up the labels. Their paint ends at RAIL_PAINT, a height for each strip,
    # and stays on along one side of two of them (RAIL_SIDE_PAINT). Top strip: its tone changes along X and
    # rises across it (TOP_STRIP_TONE, TOP_STRIP_RISE). These strips and the lip wear in soft blotches and are
    # dirty only where the frames' are (`soft`; RAIL_DIRT, TOP_DIRT, LIP_DIRT); the two end strips keep the even
    # mottle, which gives what frame 1 has on them (uneven by 3.6 to 6.3 %, 3.9 to 6.5 % and 3.4 to 4.9 % at the
    # three scales of BARE_BLOT's comment; model 3.3 to 4.7 %, 3.8 to 6.3 % and 3.5 to 7.8 %). Left end strip:
    # dull above the paint (half its tone, nine tenths at the ragged point where the paint begins), pale below
    # it and brightest at its lower tip, under a key that is at half its level at that end of the unit;
    # its paint is darker and less blue than that of the other strips (frame 1: 0.0084 to 0.0098 at B/G 1.11 to
    # 1.21 where their paint would read 0.0102 to 0.0125 at B/G 1.3). Right end strip: two tones in both frames,
    # half of its full tone down to Y 2, full at Y 3.6 and two thirds of that at Y 9. The last knot of both end
    # strips makes up for the key, which falls off over the lip: frame 1 has the strips level down to the
    # corner. Both end strips are the same metal: at their lower ends frame 1 has them at R/G 0.99 to 1.07 and
    # 0.89 to 1.0, B/G 0.77 to 0.85 and 0.83 to 0.99.
    M["trim_top"] = mat_bare("trim_top", c709(0.151, 0.162, 0.168), seed=6, scale=120.0, along="x", soft=True,
                             tone=[("x", TOP_STRIP_TONE), ("y", TOP_STRIP_RISE)],
                             mottle=("x", dirty(TOP_DIRT, 0.9, 2.2)), grime=("x", dirty(TOP_DIRT, 0.05, 0.3)),
                             paint=(dark_top, (None, None, None, TOP_STRIP_PAINT)), ragged=0.5)
    for k, (end, (up, low), d) in enumerate(zip(RAIL_PAINT, RAIL_TONE, RAIL_DIRTY)):
        M[f"rail_{k}"] = mat_bare(
            f"rail_{k}", c709(0.151, 0.162, 0.168), seed=5, soft=True,
            tone=[("y", [(-7.0, 1.18), (-6.0, 1.05), (-5.0, 0.99), (-4.3, 0.93), (-3.5, 1.02), (-2.6, 1.11),
                         (-1.0, 1.15), (0.6, 1.03), (3.5, 1.03), (5.5, 0.88)]),
                  ("y", [(RAIL_DIRT[0][0], up), (RAIL_DIRT[-1][0], low)])],
            mottle=("y", dirty(RAIL_DIRT, 0.8, 0.8 + 1.4 * d)), grime=("y", dirty(RAIL_DIRT, 0.3, 0.3 + 0.3 * d)),
            streaks=("y", dirty(RAIL_DIRT, 0.05, 0.5 * d)),
            paint=(trim, [(None, end, None, None)] + RAIL_SIDE_PAINT), ragged=0.5)
    M["trim_left"] = mat_bare("trim_left", c709(0.190, 0.190, 0.182), seed=13,
                              tone=("y", [(-7.3, 0.58), (-6.2, 0.53), (-5.0, 0.52), (-4.4, 0.56), (-3.7, 0.91),
                                          (-1.0, 0.70), (7.5, 0.58), (8.8, 1.58), (9.4, 1.50), (10.2, 1.68)]),
                              grime=("y", [(-3.6, 0.0), (7.0, 0.55)]),
                              paint=(c709(0.0321, 0.0384, 0.0442), (None, TRIM_L_PAINT[0], None, TRIM_L_PAINT[1])))
    taper = list(zip((L.UNIT_X1 - TRIM_W, L.UNIT_X1 - TRIM_W / 2, L.UNIT_X1), TRIM_R_PAINT))
    M["trim_right"] = mat_bare("trim_right", c709(0.190, 0.190, 0.182), grime=0.55, seed=9,
                               tone=("y", [(2.0, 0.97), (3.6, 1.82), (6.5, 1.45), (9.0, 1.22), (10.2, 1.62)]),
                               paint=(dark, (None, None, None, taper)), ragged=0.3)
    # Lip: under DAYS the metal is duller and dirtier than under SECONDS (frame 1: 0.63 of it, and uneven by
    # 17 % from one quarter unit to the next against 12 %). Grime and dark chips lie where the frames have them
    # (LIP_DIRT), little of either on the clean stretches, and the paint of the face wavers over its upper edge
    # (LIP_EDGE_PAINT). Its tone follows the level of the frame's band along X (LIP_TONE).
    M["lip"] = mat_bare("lip", c709(0.135, 0.135, 0.138), rough=0.5, seed=7, scale=36.0, along="x", soft=True,
                        fine=0.3, tone=("x", LIP_TONE),
                        mottle=[("x", [(LIP_PAINT[0], 1.6), (LIP_PAINT[1], 1.0)]), ("x", dirty(LIP_DIRT, 0.45, 1.5))],
                        grime=[("x", [(LIP_PAINT[0], 1.6), (LIP_PAINT[1], 0.70)]), ("x", dirty(LIP_DIRT, 0.4, 0.85))],
                        specks=("x", dirty(LIP_DIRT, 0.05, 0.55)),
                        paint=(trim, [(LIP_PAINT[0], None, LIP_PAINT[1], None)] + LIP_EDGE_PAINT))
    trans = np.linalg.solve(M709_2020, np.array(cfg["label_trans"][:3]))
    for nm, tint in zip(CELL_NAMES, LABEL_TINT):
        M[f"label_{nm}"] = mat_label(f"label_{nm}", tex[f"label_{nm}"], cfg["label_refl"], c709(*(trans * tint)),
                                     c709(0.0108, 0.0108, 0.0120))
    M["label_box"] = mat_plain("label_box", c709(0.80, 0.80, 0.78), rough=0.8)
    t = NT("emit_label")
    gain = t.n("ShaderNodeAttribute", attribute_name="gain")
    M["emit_label"] = t.surface(t.emission(t.rgb((*cfg["label_color"], 1.0)),
                                           t.math("MULTIPLY", gain.outputs[2], vals["label"])))
    M["nameplate"] = mat_print("nameplate", tex["nameplate"], c709(0.30, 0.31, 0.30), 0.35)
    M["glass"] = mat_glass("glass", tint=cfg["glass_tint"], haze=cfg["glass_haze"], dust=cfg["glass_dust"])
    M["cavity"] = mat_plain("cavity", c709(0.006, 0.006, 0.006), rough=0.85)
    M["module"] = mat_module("module", c709(*cfg["module_color"]), seed=8)
    M["screw"] = mat_plain("screw", (0.70, 0.71, 0.71, 1.0), rough=0.30, metallic=1.0)
    # black ring of an indicator lamp: matte, without gloss (a gloss would mirror the fill as a grey veil)
    M["lamp_bezel"] = mat_plain("lamp_bezel", c709(0.023, 0.023, 0.024), rough=0.9, spec=0.0)
    # Indicator lamps: colour of the body under the glass, reflectance of the streak on the dome, strength of the
    # sheen relative to the streak, colour when lit. Fitted to frame 1 (linear, x 1000; red, green, blue, SECONDS;
    # each lamp about the middle between its own screws; the model's numbers are those of the fit, under the glare
    # of a piece of the frame, see the comment at LAMP_RING). Glass below the glint: film (11.0, 5.6, 4.8), (6.0,
    # 9.1, 5.6), (7.0, 6.5, 16.0), (11.0, 6.0, 6.0), model (11.0, 5.6, 4.8), (6.0, 9.1, 5.6), (7.0, 6.5, 15.2),
    # (11.6, 6.0, 6.0) (8-bit values: a step is 0.4 to 0.8 here). Peak of the glint: film 38, 63, 97, 67, model 37,
    # 66, 89, 67 (192 samples; 39, 63, 108 and 63 at 128 with a tenth more on the blue lamp, so a peak is good to a
    # tenth). Middle of the glass (radius 0.25): film median 18.6, 19.0, 19.5, 14.6 and 95th percentile 35, 47, 76,
    # 51, model 13.7, 16.0, 19.4, 11.1 and 35, 57, 79, 58: the film's patch is broader and flatter than two lobes
    # of gloss.
    # Black ring, 0.5 to 0.7 from the axis (mean): film 5.2, 5.8, 6.2, 6.3, model 5.2, 6.2, 6.3, 6.3; darkest
    # twentieth of the lamp within 0.85 (largest channel, sRGB): film 15, 14, 17, 17, model 15, 16, 19, 16.
    # The streak is grey on the red lamp and tinted like the film's glint on the others (its pixels above half
    # the peak read (65, 68, 92) on the blue lamp and (65, 44, 46) on SECONDS).
    # Frame 2 is darker than the key of this scene makes it: its face reads 5.5 to 6.3 at DAYS and 13.0 at
    # SECONDS, here 18 to 23. The middle of the glass (median within 0.25) has 1.27, 1.18 and 1.18 of the face
    # at DAYS and 0.37 at SECONDS there, in frame 1 1.05, 0.97, 0.83 and 0.65; the model 0.48, 0.56, 0.53 and
    # 0.45 in frame 2 and 0.72, 0.74, 0.82 and 0.49 in frame 1. A glass that is as dark as frame 1 shows it
    # below the glint cannot have the face's brightness in frame 2 under one and the same light. Frame 1
    # decided.
    # No frame shows a lamp lit. Lit colours: one and the same filament lamp behind each glass, through a signal
    # glass of its colour (pipeline/metrology/jewel.py, linear Rec.2020 on the scale of the red lamp). So
    # the green is a yellowish green and brighter than the red, the blue deep and a quarter as bright, and the
    # lamp of SECONDS, whose glass is browner, an orange red.
    lens = {"days.red": (c709(0.0451, 0.0231, 0.0220), c709(0.0026), 4.6, (1.0, 0.028, 0.0, 1.0)),
            "days.green": (c709(0.0230, 0.0329, 0.0229), c709(0.0045, 0.0058, 0.0042), 2.4, (0.215, 0.528, 0.048, 1.0)),
            "days.blue": (c709(0.0239, 0.0226, 0.0499), c709(0.0075, 0.0080, 0.0115), 1.8, (0.018, 0.079, 0.218, 1.0)),
            "seconds.red": (c709(0.0392, 0.0215, 0.0240), c709(0.0057, 0.0047, 0.0064), 2.6, (1.514, 0.143, 0.0, 1.0))}
    for lid, (body, glint, sheen, onc) in lens.items():
        M[f"lens_base_{lid}"] = mat_lens_base(f"lens_base_{lid}", body)
        M[f"lens_wall_{lid}"] = mat_lens_base(f"lens_wall_{lid}", (*(LAMP_WELL[2] * c for c in body[:3]), 1.0))
        M[f"lens_{lid}"] = mat_lens(f"lens_{lid}", glint, sheen, vals[f"lamp.{lid}"], onc, L.LAMPS[lid],
                                    LAMP_SIZE.get(lid, 1.0))
    for k in range(L.N_DIGITS):
        for g in L.LED_GROUPS:
            eid = f"led.{k}.{g}"
            M[f"emit_{eid}"] = mat_led(f"led_{k}_{g}", vals[eid], cfg["led_color"], base=c709(*cfg["led_body"]))
    # Paint of the panel frames, of the joints between them and of the open frame under the sign: a dark, nearly
    # neutral paint under a glossy coat. Frame 2 shows the paint alone, no lamp is mirrored towards its camera.
    # There a member reads 1.47 (top members, 30 stations) and 1.34 (uprights, 45 stations) times the black face
    # beside it at the same height, single stations 0.8 to 2.1: the members lie at 0.007 to 0.020
    # (display-linear), at the black floor of the film, and the faces are darker there than the model's. The
    # members of the open frame read 1.87 times the faces under them. Here 1.50, 1.51 and 1.80. The hue of the
    # film's members there is neutral (R/G 0.93 to 0.96, B/G 1.0 at the floor; open frame 1.00 and 0.92), here
    # R/G 0.95, B/G 0.93 and 1.01, 0.88. In frame 1 a member shows this paint and on it the mirror image of the
    # long lamp in the coat (LAMP_*): the paint alone reads 0.016 to 0.018 there and the darkest members of the
    # film, the left upright and the lowest member of panel 5, 0.019 to 0.035.
    # Inferred: the roughness of the coat. The image of the lamp ends over 8 units along the top member of
    # panel 4 (3.4 degrees of its direction), which a coat of roughness 0.15 would give if the lamp ended
    # sharply; the coat is at least that smooth, and 0.08 is a choice.
    M["olive"] = mat_gloss_paint("olive", c709(0.0498, 0.0471, 0.0446), seed=9, dust=0.5)
    # Sides of the sign box and of the panel boxes. Reference frame 1 sees their undersides in the light of the
    # room only, as a dark blue, sRGB about (12, 20, 28): in that cool light a neutral dark paint. Satin.
    M["box_dark"] = mat_paint("box_dark", c709(0.052, 0.060, 0.060), rough=0.35, var=0.15, seed=10)
    # Frame of the sign: the same coat on a lighter and warmer paint. No one paint gives its four members.
    # Frame 2, which shows the paint alone, has 0.026 to 0.041 on the top member and 0.016 to 0.023 on the
    # bottom one (both rising to the right), 0.014 to 0.018 on the left and 0.026 to 0.032 on the right one;
    # here 0.026 to 0.028, 0.028, 0.026 to 0.027 and 0.028 to 0.030: the top member 0.77 of the film, the
    # bottom one 1.41, the left one 1.59, the right one 1.09, and 1.08 over the four weighted by their length.
    # In frame 1 the bottom and the right member carry the image of the long lamp and the top member a faint
    # one (LAMP_SIGN); the left member, which the image does not reach, reads 0.020 to 0.026 there and 0.029
    # to 0.032 here (1.24 to 1.47). So the left member is darker than this paint in both frames and the top
    # one lighter in frame 2; the level is kept between them. Hue: B/G 0.82 to 0.95 in frame 2 and 0.66 to
    # 0.74 in frame 1, here 0.78 to 0.79 on the paint alone; the film's R/G is raised by the red face beside
    # the members (1.0 to 1.2 in frame 2, 1.3 to 1.7 in frame 1) and was not used.
    M["olive_sign"] = mat_gloss_paint("olive_sign", c709(0.0887, 0.0793, 0.0647), seed=15, dust=0.3)
    M["lightbox"] = mat_plain("lightbox", c709(0.82, 0.82, 0.80), rough=0.7)
    M["sign_face"] = mat_sign_face("sign_face", tex["sign_mask"], tex["sign_mottle"], tex["sign_stain"])
    t = NT("emit_sign")
    M["emit_sign"] = t.surface(t.emission(t.rgb(cfg["sign_color"]), vals["sign"]))
    for n in L.LEVELS:
        t = NT(f"emit_level_{n}")
        M[f"emit_level.{n}"] = t.surface(t.add_shader(
            t.diffuse(c709(0.82, 0.82, 0.80), 0.7), t.emission(t.rgb((*cfg["level_color"], 1.0)), vals[f"level.{n}"])))
    M["panel_face"] = mat_plain("panel_face", c709(0.0257, 0.0295, 0.0257), rough=0.9, spec=0.15)
    M["panel_numeral"] = mat_numeral("panel_numeral", c709(0.159, 0.259, 0.371), c709(0.660, 0.803, 0.907))
    # Wall paints. Reference frame 1 looks at the wall within 5 to 10 degrees of the mirror direction of the key
    # lamps and from below, where the room is bright, so the sheen of a paint shows in the pool of the wall
    # light and not where only the room lights the wall. There the clamp plates are as dark as the sheets and
    # the rims 1.4 to 2 times as bright; in the pool the plates are 2.3 times and the level rims 3 to 5 times
    # as bright as the sheets (a broad sheen, not a mirror). Hence one dark paint, matt on the sheets and satin
    # on the plates, and a lighter satin paint on the rims.
    # Along a rim the level changes by a third over four to eight units, on both rims of a channel alike, so
    # the sheen of the rims is uneven. Below that the two rims of a channel differ: in frame 1 their levels,
    # less the mean over six units, correlate 0.55 and -0.07 on the middle channel left and right of the
    # board, 0.40 on the lower channel and 0.94 and 0.22 on the upper one, so every rim also has patches of
    # its own (mat_rim). The pattern that the rims of a channel share is taken from the place in
    # the noise where the middle channel left of the unit has the levels of frame 1 (its upper rim between
    # X -8 and 0: 0.052 to 0.060 there). The upright rims at the seams read 0.3 to 0.45 of the level rims beside
    # them in the pool and like them outside it: the same paint with little sheen. They show its colour, a
    # neutral grey (sRGB 38, 45, 47 in frame 1 at the edge of the pool).
    # The band between the rims. Frame 1 shows its lit strip just above the lower rim of the middle channel at
    # sRGB 18, 27, 28 right of the unit (X 70 to 86) and 14, 22, 24 left of it (X -16 to -6): red 0.57 and 0.58
    # of green and blue 1.05 and 1.17 of it, linear, where the sheets beside it have 0.59 and 0.69, 1.00 and
    # 0.96. So the strip has the cast of the sheets or is bluer, at 0.77 and 0.54 of their level; the part of
    # the band that the upper rim shades reads 2, 11, 15. Frame 2, in a light of its own from below, has the
    # band a neutral to warm grey (22, 22, 19 under the upper rim, falling to 11, 11, 10), 0.53, 0.47, 0.34
    # (red, green, blue) of the sheet beside it; all of its wall is more neutral than the model's (rims 39, 40,
    # 41; model 35, 45, 51). The two frames disagree and frame 1 decides, its light being the rig's: the paint
    # is a dark blue-grey that gives the lit strip 17, 25, 25 on both sides and the shaded part 5, 12, 18. (The
    # brown of frame 2, 0.031, 0.027, 0.015, gave an olive 17, 20, 16 in frame 1.) The upright seam at X 9.6
    # has the same face, lit below the unit: 15, 20, 19 in frame 1 (model 16, 23, 23; with the brown 17, 19,
    # 15) and a neutral 10 in frame 2 (model 9, 16, 18; with the brown 10, 12, 9). The finish is not resolved
    # and is the sheets' own.
    # The tubes: a dark matt paint. Between the unit and the number panels the key lights them (KEY_MASK), and
    # there frame 1 shows the lit side of a tube at sRGB 41 to 59, 5 to 9 pixels wide at half height on a tube
    # 11.8 pixels wide; above the unit, in the light of the room alone, it is as dark as the sheets, which a
    # paint with a sheen is not. In that light the tubes have the cast of the sheets: over their lit length
    # frame 1 has them at sRGB 34, 41, 40 (left) and 36, 46, 44 (right), red 0.72 and 0.67 of green and blue
    # 0.93 and 0.95 of it, linear.
    M["pole"] = mat_paint("pole", c709(0.0376, 0.0536, 0.0544), rough=0.75, spec=0.5, var=0.15, grain=0.1,
                          seed=11, bevel=0.0)
    rim = c709(0.129, 0.1206, 0.129)
    M["wall_rim"] = mat_rim("wall_rim", rim, rough=(0.56, 0.47), spec=(0.8, 2.1), where=(37.2, 20.4, 27.6432))
    M["wall_rim_up"] = mat_rim("wall_rim_up", rim, rough=(0.56, 0.47), spec=(0.25, 0.56), where=(52.7384, 28.9, 39.1),
                               upright=True)
    M["wall_band"] = mat_paint("wall_band", c709(0.028, 0.043, 0.047), rough=0.60, spec=0.35, var=0.15, grain=0.1,
                              seed=13, dust=0.0)
    M["wall_back"] = mat_plain("wall_back", c709(0.035, 0.035, 0.036), rough=0.9)
    M["bracket"] = mat_paint("bracket", c709(0.039, 0.039, 0.038), rough=0.42, spec=0.88, var=0.15, grain=0.1,
                             wear=0.10, wear_scale=40.0, seed=14, dust=0.4)
    M["wall_bolt"] = mat_paint("wall_bolt", c709(0.039, 0.039, 0.038), rough=0.42, spec=0.88 * WALL_BOLT_SHEEN,
                               var=0.15, grain=0.1, wear=0.10, wear_scale=40.0, seed=14, dust=0.4)
    M["pilaster"] = mat_paint("pilaster", c709(0.074, 0.076, 0.076), rough=0.6, spec=0.3, var=0.15, seed=16)

    build_unit(sc, M, cfg)
    build_leds(sc, M, cfg)
    build_sign(sc, M, cfg)
    build_panels(sc, M, cfg)
    build_supports(sc, M, cfg)
    build_wall(sc, M, cfg)
    build_lights(sc, cfg)

    world = bpy.data.worlds.new("world")
    scene.world = world
    dome = vals["room.fill"] * cfg.get("dome", 1.0) * cfg.get("rig_gain", {}).get("fill_room", 1.0) * DOME_REL
    world_dome(world, cfg["fill_color"], dome)
    world.lightgroup = emitter_group("cal.fill_room" if cfg.get("split_lights") else "room.fill")
    world.cycles_visibility.camera = False
    sc.materials = M
    return scene, vl, cfg, sc
