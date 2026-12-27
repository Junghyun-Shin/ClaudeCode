"""Numerals of the five DEFCON level panels as polygons.

Coordinates are panel-relative in LED pitches: x from the left edge of the panel's box, y down from its top
edge (the box is 13.1 x 13.1). The outlines lie on the face of the panel. They are the contours at half height
between the brightness of a piece and that of the face in reference frame 1, rectified onto the face plane and
registered on the inner edges of the frame of each panel, taken as 0.45 .. 12.65 (the fitted camera of that
frame draws the panels 1 to 4 % too large), then regularised: straight edges, one left and one right edge per
stem, one line per diagonal. The numerals are stencil-like: strokes are separate pieces.

Read that way the unlit numerals have stems 1.43 to 1.50 wide, bars 1.39 to 1.43 high and gaps of 0.43 to 0.50,
between a cap line at 0.82 and a base line at 12.49. The 3 is lit in both frames and reads 0.1 to 0.15 heavier
(stems 1.62, bars 1.51, gaps 0.31 to 0.32): it is kept as the frames show it.
"""


def _r(x0, x1, y0, y1):
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]


GLYPHS = {
    3: [
        [(2.72, 0.74), (10.28, 0.74), (10.28, 3.28), (8.65, 3.28), (8.65, 2.25), (2.72, 2.25)],
        [(8.65, 3.60), (10.28, 3.60), (10.28, 4.30), (8.71, 5.82), (10.28, 7.35), (10.28, 8.05), (8.65, 8.05),
         (6.46, 5.82)],
        _r(8.65, 10.28, 8.36, 10.67),
        _r(2.72, 10.28, 11.01, 12.53),
    ],
    5: [
        [(2.95, 0.82), (10.28, 0.82), (10.28, 2.22), (4.42, 2.22), (4.42, 3.02), (2.95, 3.02)],
        _r(2.95, 4.42, 3.47, 4.75),
        [(2.95, 5.23), (10.28, 5.23), (10.28, 7.61), (8.78, 7.61), (8.78, 6.66), (2.95, 6.66)],
        _r(8.78, 10.28, 8.07, 9.93),
        [(2.95, 11.09), (7.86, 11.09), (8.94, 10.39), (10.28, 10.39), (10.28, 11.03), (8.55, 12.49),
         (2.95, 12.49)],
    ],
    4: [
        [(5.13, 0.83), (6.56, 0.83), (5.88, 3.05), (4.45, 3.05)],
        [(4.30, 3.53), (5.73, 3.53), (4.52, 7.51), (3.09, 7.51)],
        _r(7.36, 8.87, 5.57, 7.55),
        _r(2.63, 10.22, 9.00, 10.41),
        [(2.95, 7.97), (4.38, 7.97), (4.06, 9.00), (2.63, 9.00)],
        _r(7.36, 8.87, 7.98, 9.00),
        _r(7.36, 8.87, 10.88, 12.49),
    ],
    2: [
        [(2.87, 0.80), (10.42, 0.80), (10.42, 3.19), (8.93, 3.19), (8.93, 2.20), (4.34, 2.20), (4.34, 2.71),
         (2.87, 2.71)],
        [(8.78, 3.66), (10.42, 3.66), (10.42, 4.04), (4.29, 10.07), (2.92, 10.07), (2.92, 9.42)],
        [(2.87, 10.53), (4.34, 10.53), (4.34, 11.10), (10.82, 11.10), (10.82, 12.49), (2.87, 12.49)],
    ],
    1: [
        [(6.42, 0.82), (7.77, 0.82), (7.77, 3.24), (6.31, 3.24), (6.31, 2.34), (4.94, 2.34), (5.19, 1.66),
         (5.80, 0.97)],
        _r(6.31, 7.77, 3.73, 5.65),
        _r(6.31, 7.77, 6.10, 7.88),
        _r(6.31, 7.77, 8.38, 10.12),
        [(6.36, 10.63), (7.77, 10.63), (7.77, 12.49), (4.94, 12.49), (4.94, 11.11), (6.08, 11.11)],
        _r(8.21, 9.27, 11.13, 12.44),
    ],
}
PANEL_SIZE = 13.1
