"""Board layout constants in board coordinates.

Unit: one LED pitch. X to the right, Y down, origin at the centre of the top-left LED of the first digit.
Values come from the rectified reference frames (pipeline/metrology); see docs/SPEC.md for what was
measured and what was inferred.
"""
DIGIT_DX = 6.09          # offset between the two digits of a window
MODULE_DX = 18.846       # offset between neighbouring modules
N_DIGITS = 8
LED_GROUPS = ["a", "b", "c", "d", "e", "f", "g", "tl", "tr", "ml", "mr", "bl", "br"]
GROUP_DOTS = {  # (col, row) of each LED in a group, col 0..3, row 0..6
    "a": [(1, 0), (2, 0)], "g": [(1, 3), (2, 3)], "d": [(1, 6), (2, 6)],
    "f": [(0, 1), (0, 2)], "e": [(0, 4), (0, 5)], "b": [(3, 1), (3, 2)], "c": [(3, 4), (3, 5)],
    "tl": [(0, 0)], "tr": [(3, 0)], "ml": [(0, 3)], "mr": [(3, 3)], "bl": [(0, 6)], "br": [(3, 6)],
}
SEGMENTS = {0: "abcdef", 1: "bc", 2: "abged", 3: "abgcd", 4: "fgbc", 5: "afgcd", 6: "afgedc", 7: "abc",
            8: "abcdefg", 9: "abcdfg"}
JUNCTIONS = {"tl": "af", "tr": "ab", "ml": "feg", "mr": "bcg", "bl": "ed", "br": "cd"}

UNIT_X0, UNIT_X1 = -4.75, 70.65
UNIT_Y0, UNIT_Y1 = -8.05, 10.4
SIGN = (16.6, 13.15, 49.4, 19.75)          # x0, y0, x1, y1 (outer frame)
PANEL_X0, PANEL_PITCH, PANEL_W = -0.5, 13.4, 13.1
PANEL_Y0, PANEL_Y1 = 24.3, 37.4
LEVELS = [5, 4, 3, 2, 1]                   # left to right
LAMPS = {"days.red": (0.25, 8.63), "days.green": (4.5, 8.63), "days.blue": (9.0, 8.63), "seconds.red": (60.95, 8.63)}

PLATE_W_UNITS, PLATE_H_UNITS = 120.0, 75.0
PLATE_CX, PLATE_CY = 32.95, 14.65
SAFE_MARGIN = 3.0
TIERS = {"1k": 8.0, "2k": 16.0, "4k": 32.0}   # pixels per unit


def digit_x(k):
    return (k // 2) * MODULE_DX + (k % 2) * DIGIT_DX


def panel_rect(i):
    x0 = PANEL_X0 + i * PANEL_PITCH
    return (x0, PANEL_Y0, x0 + PANEL_W, PANEL_Y1)


def plate_geometry(tier):
    ppu = TIERS[tier]
    w, h = int(round(PLATE_W_UNITS * ppu)), int(round(PLATE_H_UNITS * ppu))
    ox = w / 2 - PLATE_CX * ppu
    oy = h / 2 - PLATE_CY * ppu
    return dict(ppu=ppu, width=w, height=h, origin=(ox, oy))


def to_px(g, x, y):
    return g["origin"][0] + x * g["ppu"], g["origin"][1] + y * g["ppu"]


def rect_px(g, r):
    x0, y0 = to_px(g, r[0], r[1])
    x1, y1 = to_px(g, r[2], r[3])
    return [x0, y0, x1 - x0, y1 - y0]


def emitter_ids():
    ids = ["room.key", "room.fill"]
    ids += [f"led.{k}.{grp}" for k in range(N_DIGITS) for grp in LED_GROUPS]
    ids += [f"level.{n}" for n in LEVELS]
    ids += ["sign", "label"]
    ids += [f"lamp.{n}" for n in LAMPS]
    return ids
