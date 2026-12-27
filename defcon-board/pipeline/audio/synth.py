#!/usr/bin/env python
"""Physically based synthesis of the DEFCON board sound assets (docs/RUNTIME_SPEC.md section 8).

Usage:  synth.py [out_dir]          (default: <repo>/app/audio)

Writes 48 kHz, 16 bit stereo WAV files and manifest.json, and prints a measurement report (duration, peak,
RMS, spectral centroid, decay times, loop seam). numpy and scipy only. The output is deterministic: every
random quantity comes from a fixed seed, so a second run reproduces the files bit for bit.

Nothing here is a stock beep. Each sound is computed from a small physical model:

relay_on_N.wav / relay_off_N.wav   (a general purpose control relay on the back plate of the board's box)
    1. A lumped electromechanical simulation of the relay at 960 kHz: coil circuit with a saturating magnetic
       circuit (state: flux linkage), armature mass on a return spring between the pole face and the backstop,
       the moving contact as a second mass on its blade spring, and Hunt-Crossley (Hertzian, lossy) contact
       forces at the pole face, the backstop and between the contacts. Armature impact, armature rebound and
       contact bounce are not scripted: they are what the equations do. Takes differ because each one draws
       its own supply voltage, coil resistance, gaps, spring preload and contact losses within tolerances.
    2. The simulated forces drive the parts that radiate:
       - the steel back plate the relay is screwed to. Below its coincidence frequency a point-driven plate
         radiates like a piston with volume acceleration F / m'' (force over mass per area), so the sound
         pressure follows the force that reaches the plate: the reaction of the relay frame, low-passed by the
         relay's own mass on the plate's point impedance. This is the body of the click. The plate's bending
         modes (plate theory, loss factor of a wired panel) add its short reverberant field;
       - the relay's thin steel cover: plate bending modes of its faces, the short metallic ring;
       - the frame (yoke) and the contact blades (beam modes), weak radiators;
       - "acceleration noise": the struck parts are small against the wavelength, so they radiate a pulse
         that follows the rate of change of the impact force. It gives the click its edge.
       Mode frequencies come from plate and beam theory for the stated dimensions and materials, decay times
       from loss factors (T60 = 2.2 / (eta f)). The relative levels of the parts are radiation estimates
       (see RELAY_MIX), fixed once on the nominal relay, so that level differences between takes are physical.
    3. Airborne sound from inside the box loses its highs on the way out (box filter), then everything goes
       through the room: an image-source model of a 6.5 x 5.2 x 2.9 m control room with a carpet, an acoustic
       tile ceiling and furnished walls, for a source on the board's wall and a near-coincident cardioid pair
       (ORTF) 2.4 m in front of it. The direct sound is identical in both channels.
    Time zero of a file is 0.5 ms before the contacts close (relay_on) or open (relay_off), i.e. before the
    instant the lamp circuit switches; the armature impact follows a fraction of a millisecond later.

tick_N.wav   (the one-second stepping pulse of the timebase module)
    A light pawl drops onto a plastic stop and rebounds once or twice (Hertzian pulses computed from mass,
    speed and contact stiffness). The force drives the module's circuit board (same piston-like radiation
    and plate modes as above), the plate modes of its small ABS case and an acceleration-noise pulse. Same
    box and room as the relay.

room_tone.wav   (ventilation rumble plus faint transformer hum)
    Synthesised in the frequency domain as an exactly periodic signal of 8 s, so it loops without a seam by
    construction: Gaussian noise with the spectrum of duct-borne ventilation noise, coloured by the axial
    modes of the room, with slow band-wise level fluctuations (turbulence), plus the magnetostriction hum of
    a mains transformer (120 Hz and harmonics for 60 Hz mains) with slowly wandering partials. All
    modulators have a whole number of cycles in the loop. The two channels have the coherence of two points
    17 cm apart in a diffuse sound field (identical rumble, independent hiss). The file carries the loop with
    0.5 s of periodic continuation on both sides (loop points in the manifest), so that even a resampling
    decoder cannot damage the loop points.
"""
import json
import math
import os
import struct
import sys

import numpy as np
from scipy import signal

SR = 48000                 # output sample rate
OS = 4                     # the impact sounds are computed at OS * SR
FS_SIM = 960000            # relay simulation rate (5 * OS * SR)
SEED = 20261212
MU0 = 4e-7 * math.pi
C_AIR = 343.0

RELAY_TAKES = 5
TICK_TAKES = 6
RELAY_PEAK_DBFS = -4.0     # loudest relay take; every relay file shares one scale factor
TICK_PEAK_DBFS = -12.0     # loudest tick take
ROOM_RMS_DBFS = -24.0
ROOM_LOOP_S = 8.0
ROOM_PAD_S = 0.5
MAINS_HZ = 60.0
LEAD_S = 0.0005            # time before the switching instant in the impact files
RELAY_LENGTH_S = 0.40
RELAY_SIM_S = 0.10         # simulated time after the coil switches
TICK_LENGTH_S = 0.28

STEEL = dict(E=200e9, rho=7800.0, nu=0.29)
BRONZE = dict(E=110e9, rho=8800.0, nu=0.34)
ABS = dict(E=2.3e9, rho=1050.0, nu=0.36)
FR4 = dict(E=22e9, rho=1850.0, nu=0.14)


# ----------------------------------------------------------------------------------------------------------
# relay: lumped electromechanical model
# ----------------------------------------------------------------------------------------------------------
RELAY = dict(
    V=24.0,            # supply, V
    R=650.0,           # coil resistance, ohm
    N=5200,            # turns
    A=28e-6,           # pole face area, m^2
    B_sat=1.5,         # saturation flux density of the iron, T
    x_fe=0.06e-3,      # air gap equivalent of the iron path and the residual shim, m
    g0=0.70e-3,        # armature travel at the pole face, m
    xc=0.28e-3,        # armature gap at which the contacts touch (the rest is over-travel), m
    lever=1.6,         # contact travel / pole face travel
    m_a=2.0e-3,        # armature mass referred to the pole face, kg
    m_c=0.25e-3,       # moving contact and blade tip, kg
    k_b=900.0,         # contact blade stiffness, N/m
    c_b=0.05,          # blade damping, N s/m
    F_r0=0.60,         # return spring preload, N
    k_r=150.0,         # return spring rate, N/m
    c_a=0.05,          # hinge friction, N s/m
    k_seat=3.0e8,      # Hertz stiffness armature / pole face (iron on iron), N/m^1.5
    lam_seat=4.5,      # Hunt-Crossley loss, s/m
    k_stop=7.0e7,      # armature / backstop (a bent brass tab: softer than the pole face)
    lam_stop=5.0,
    k_con=6.0e7,       # contact / contact (silver alloy buttons)
    lam_con=1.8,
    V_clamp=27.0,      # clamp voltage across the coil at turn-off (zener), V
)

# +- tolerance of each parameter between takes (uniform)
RELAY_TOL = dict(V=0.04, R=0.03, g0=0.03, xc=0.06, F_r0=0.06, k_b=0.05, c_b=0.3, c_a=0.3, k_seat=0.2,
                 lam_seat=0.3, k_stop=0.2, lam_stop=0.3, k_con=0.2, lam_con=0.3, V_clamp=0.05)

# Back plate of the box that carries the relays: 1.5 mm steel, 260 x 180 mm between its fixings.
PLATE = dict(a=0.26, b=0.18, h=1.5e-3, mat=STEEL, eta=0.14, body_mass=0.045)   # relay with socket: 45 g

# Relative levels of the radiating parts, defined on the nominal relay (mode 'on', no tolerances).
#   plate direct field   p = rho0 F / (2 pi m'' r): about 0.15 Pa at 1 m for the 10 N that reach the plate
#   plate modes          radiated energy / direct energy = sigma pi c0^2 m'' / (Z omega eta), about 0.1 ... 0.45
#                        between 2 kHz and 500 Hz for a radiation efficiency sigma of 0.005 ... 0.01 and the
#                        loss factor 0.14 of a plate that carries wiring and is bolted to the wall bracket
#   cover ring           a face mode (modal mass 1 g) that takes 5 % of the armature's impulse moves at
#                        0.08 m/s and gives about 0.07 Pa at 1 m around 3 kHz: 0.5 x the plate; the steel
#                        cover is the bright part of a relay click, so it is taken at the upper end
#   acceleration noise   p = rho0 a^3 / (2 c0 r) x jerk: about 0.03 Pa for a 5 mm body stopped from 0.8 m/s in
#                        160 us, as much again from the pole piece: 0.4 x the plate
#   frame, blades        small surfaces, 15 to 20 dB under the cover
RELAY_MIX = dict(panel_energy=0.25, cover_peak=0.90, accel_peak=0.40, frame_peak=0.16, blades_peak=0.10)

# Timebase module: 1.6 mm circuit board 150 x 100 mm with parts on it, pawl mechanism of 10 g.
BOARD = dict(a=0.150, b=0.100, h=1.6e-3, mat=FR4, eta=0.14, body_mass=0.010, mass_per_area=4.2)
TICK_MIX = dict(board_energy=0.20, case_peak=0.60, accel_peak=0.40)

# Control room (metres): x along the board's wall, y out of that wall, z up.
ROOM = dict(
    size=(6.5, 5.2, 2.9),
    source=(2.9, 0.0, 1.6),              # the board, on the wall: a baffled source
    listener=(3.3, 2.4, 1.25),           # seated in front of it
    mic_spacing=0.17, mic_angle_deg=55.0,   # ORTF: two cardioids, 17 cm apart, +-55 degrees
    bands=(125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0),
    # energy absorption coefficients per octave band
    floor=(0.03, 0.06, 0.14, 0.37, 0.60, 0.65, 0.65),          # carpet on concrete
    ceiling=(0.45, 0.70, 0.65, 0.75, 0.80, 0.75, 0.70),        # suspended mineral fibre tiles
    walls=(0.40, 0.38, 0.36, 0.36, 0.38, 0.42, 0.45),          # plasterboard behind consoles, cabinets, a curtain
    air_db_per_m=(0.0003, 0.001, 0.002, 0.005, 0.010, 0.030, 0.105),
    scatter_m=0.012,                     # position scatter of an image per reflection (furniture, relief)
    length_s=0.40,
)


def simulate_relay(mode, p, t_end):
    """Integrate the relay. mode 'on': coil switched on at t = 0 from rest; 'off': coil switched off at t = 0
    from the energised steady state. Returns force histories (N) at FS_SIM and the contact event time (s)."""
    fs = FS_SIM
    dt = 1.0 / fs
    n = int(t_end * fs)
    k_mag = MU0 * p['N'] ** 2 * p['A']                 # gap inductance L(x) = k_mag / (x + x_fe)
    psi_s = p['N'] * p['B_sat'] * p['A']               # flux linkage at saturation
    g0, xc, r = p['g0'], p['xc'], p['lever']
    m_a, m_c, k_b, c_b = p['m_a'], p['m_c'], p['k_b'], p['c_b']
    R, x_fe = p['R'], p['x_fe']
    ks, ls = p['k_seat'], p['lam_seat']
    kt, lt = p['k_stop'], p['lam_stop']
    kh, lh = p['k_con'], p['lam_con']
    Fr0, kr, c_a = p['F_r0'], p['k_r'], p['c_a']
    inv2k = 1.0 / (2.0 * k_mag)

    def current(psi, x):
        return psi * (x + x_fe) / k_mag * (1.0 + (psi / psi_s) ** 6)

    if mode == 'on':
        # at rest on the backstop, pressed into it by the return spring
        x = g0 + (Fr0 / kt) ** (2.0 / 3.0)
        y = r * (x - xc)
        psi = 0.0
        V = p['V']
    else:
        # energised steady state: find the flux for i = V / R, then the static seat and contact deflections
        lo, hi = 0.0, 3.0 * psi_s
        for _ in range(100):
            mid = 0.5 * (lo + hi)
            if current(mid, 0.0) < p['V'] / R:
                lo = mid
            else:
                hi = mid
        psi = lo
        x, y = 0.0, 0.0
        for _ in range(60):
            fc = k_b * (y - r * (x - xc))              # blade force pressing the contacts together
            y = -(fc / kh) ** (2.0 / 3.0)
            hold = psi * psi * inv2k - Fr0 - kr * (g0 - x) - r * fc
            x = -(max(hold, 0.0) / ks) ** (2.0 / 3.0)
        V = -p['V_clamp']
    v = 0.0
    w = 0.0

    f_seat = np.zeros(n)
    f_stop = np.zeros(n)
    f_con = np.zeros(n)
    f_net = np.zeros(n)                                # force on the moving masses = -reaction on the frame
    t_contact = None
    sqrt = math.sqrt
    for j in range(n):
        i = psi * (x + x_fe) / k_mag * (1.0 + (psi / psi_s) ** 6)
        psi += (V - R * i) * dt
        if psi < 0.0:
            psi = 0.0                                   # the clamp stops conducting when the current is gone
        fm = psi * psi * inv2k
        fb = -k_b * (y - r * (x - xc)) - c_b * (w - r * v)   # blade force on the contact mass
        fc = 0.0
        if y < 0.0:
            d = -y
            fc = kh * d * sqrt(d) * (1.0 - lh * w)
            if fc < 0.0:
                fc = 0.0
        fa = -fm + Fr0 + kr * (g0 - x) - c_a * v - r * fb
        fs_ = 0.0
        ft = 0.0
        if x < 0.0:
            d = -x
            fs_ = ks * d * sqrt(d) * (1.0 - ls * v)
            if fs_ < 0.0:
                fs_ = 0.0
            fa += fs_
        elif x > g0:
            d = x - g0
            ft = kt * d * sqrt(d) * (1.0 + lt * v)
            if ft < 0.0:
                ft = 0.0
            fa -= ft
        if t_contact is None:
            if (mode == 'on' and fc > 0.0) or (mode == 'off' and fc == 0.0 and y > 0.0):
                t_contact = j * dt
        v += fa / m_a * dt
        x += v * dt
        w += (fb + fc) / m_c * dt
        y += w * dt
        f_seat[j] = fs_
        f_stop[j] = ft
        f_con[j] = fc
        f_net[j] = fa + fb + fc
    return dict(seat=f_seat, stop=f_stop, con=f_con, net=f_net, t_contact=t_contact, x_end=x, y_end=y)


def pulses(force, fs, floor=0.02):
    """Contact episodes of a force history: [(start s, duration s, peak N, impulse N s), ...]."""
    on = force > floor
    d = np.diff(on.astype(np.int8))
    starts = list(np.flatnonzero(d == 1) + 1)
    ends = list(np.flatnonzero(d == -1) + 1)
    if on[0]:
        starts.insert(0, 0)
    if on[-1]:
        ends.append(len(force))
    return [(a / fs, (b - a) / fs, float(force[a:b].max()), float(force[a:b].sum() / fs)) for a, b in zip(starts, ends)]


# ----------------------------------------------------------------------------------------------------------
# structures: mode tables from plate and beam theory
# ----------------------------------------------------------------------------------------------------------
def plate_modes(a, b, h, mat, eta, fmax, edge=0.0, drive=(0.21, 0.27), tilt=0.0, fref=1000.0, mass_per_area=None):
    """Bending modes of a rectangular plate a x b x h (m).

    edge = 0 is simply supported, 0.5 clamped (the usual (m + edge) approximation). Returns
    [(f Hz, T60 s, gain)], gain = mode shape at the drive point x radiation factor of the mode: odd-odd modes
    move net volume and radiate best, modes with one or two even indices radiate as dipoles / quadrupoles;
    `tilt` is the exponent of the radiation efficiency's rise with frequency (amplitude).
    """
    c = math.sqrt(mat['E'] * h * h / (12.0 * mat['rho'] * (1.0 - mat['nu'] ** 2)))
    if mass_per_area is not None:
        c *= math.sqrt(mat['rho'] * h / mass_per_area)     # added mass lowers every mode
    out = []
    for m in range(1, 40):
        for n in range(1, 40):
            f = 0.5 * math.pi * c * (((m + edge) / a) ** 2 + ((n + edge) / b) ** 2)
            if f > fmax:
                break
            shape = abs(math.sin(m * math.pi * drive[0]) * math.sin(n * math.pi * drive[1]))
            rad = (1.0 if m % 2 else 0.4) * (1.0 if n % 2 else 0.4) / math.sqrt(m * n)
            out.append((f, 2.2 / (eta * f), shape * rad * (f / fref) ** tilt))
    return sorted(out)


def beam_modes(length, h, mat, eta, fmax, kind, gains=(1.0, 0.7, 0.5, 0.35)):
    """Bending modes of a flat beam of thickness h: kind 'cantilever' or 'clamped-pinned'."""
    betas = dict(cantilever=(1.8751, 4.6941, 7.8548, 10.9955), **{'clamped-pinned': (3.9266, 7.0686, 10.2102, 13.3518)})[kind]
    c = math.sqrt(mat['E'] / (12.0 * mat['rho'])) * h
    out = []
    for beta, g in zip(betas, gains):
        f = beta * beta * c / (2.0 * math.pi * length * length)
        if f <= fmax:
            out.append((f, 2.2 / (eta * f), g))
    return out


def plate_mount(spec):
    """Point impedance of the (infinite) plate, the corner frequency above which a body of the given mass no
    longer passes its force on to the plate, and the plate's first mode (below it the plate is stiff)."""
    mat, h = spec['mat'], spec['h']
    bend = mat['E'] * h ** 3 / (12.0 * (1.0 - mat['nu'] ** 2))
    m_area = spec.get('mass_per_area', mat['rho'] * h)
    z = 8.0 * math.sqrt(bend * m_area)
    return dict(z=z, f_mount=z / (2.0 * math.pi * spec['body_mass']), m_area=m_area)


def relay_structures():
    """Mode tables of the parts that radiate the relay's sound. Dimensions in metres."""
    cover = []
    # thin steel dust cover 30 x 26 x 42 mm, 0.4 mm wall, crimped to the base (edges between supported and
    # clamped); two pairs of side faces and the top
    for (a, b), w, drive in (((0.030, 0.042), 1.0, (0.19, 0.13)), ((0.026, 0.042), 0.9, (0.23, 0.16)),
                             ((0.030, 0.026), 0.8, (0.31, 0.22))):
        cover += [(f, t60, g * w) for f, t60, g in plate_modes(a, b, 0.4e-3, STEEL, 0.025, 15000.0, edge=0.35, drive=drive, tilt=0.3, fref=4000.0)]
    # the frame is riveted to the core and sits in the plastic base: well damped
    frame = beam_modes(0.036, 1.6e-3, STEEL, 0.12, 15000.0, 'cantilever', gains=(0.6, 1.0, 0.5))
    blades = (beam_modes(0.018, 0.30e-3, BRONZE, 0.06, 15000.0, 'clamped-pinned', gains=(1.0, 0.8, 0.5))
              + beam_modes(0.012, 0.30e-3, BRONZE, 0.06, 15000.0, 'cantilever', gains=(0.6, 0.8, 0.4)))
    panel = plate_modes(PLATE['a'], PLATE['b'], PLATE['h'], PLATE['mat'], PLATE['eta'], 5000.0, edge=0.2, drive=(0.37, 0.29), tilt=0.25, fref=600.0)
    return dict(cover=cover, frame=frame, blades=blades, panel=panel)


def tick_structures():
    case = plate_modes(0.044, 0.036, 1.6e-3, ABS, 0.065, 15000.0, edge=0.3, drive=(0.27, 0.33), tilt=0.2, fref=3000.0)
    case += [(f, t60, 0.7 * g) for f, t60, g in plate_modes(0.044, 0.018, 1.6e-3, ABS, 0.065, 15000.0, edge=0.3, drive=(0.4, 0.3), tilt=0.2, fref=3000.0)]
    board = plate_modes(BOARD['a'], BOARD['b'], BOARD['h'], BOARD['mat'], BOARD['eta'], 6000.0, edge=0.1, drive=(0.31, 0.43), tilt=0.25, fref=1000.0,
                        mass_per_area=BOARD['mass_per_area'])
    return dict(case=case, board=board)


def modal_response(force, fs, modes, jitter=None):
    """Sum of modal responses to a force history. Each mode is the velocity-type resonator
    H(s) = s / (s^2 + 2 a s + w^2) (unit initial amplitude per unit impulse, no static response),
    discretised with the bilinear transform pre-warped to the mode frequency."""
    out = np.zeros(len(force))
    for idx, (f, t60, g) in enumerate(modes):
        if jitter is not None:
            f = f * jitter[0][idx]
            g = g * jitter[1][idx]
        w = 2.0 * math.pi * f
        alpha = 6.908 / t60
        k = w / math.tan(w / (2.0 * fs))
        a0 = k * k + 2.0 * alpha * k + w * w
        b = np.array([k, 0.0, -k]) / a0
        a = np.array([1.0, (2.0 * w * w - 2.0 * k * k) / a0, (k * k - 2.0 * alpha * k + w * w) / a0])
        out += g * signal.lfilter(b, a, force)
    return out


def mode_jitter(rng, n, df, dg_db):
    """Per-take scatter of mode frequencies (relative) and gains (dB): where and how the part is struck."""
    return (1.0 + df * rng.uniform(-1.0, 1.0, n), 10.0 ** (dg_db * rng.uniform(-1.0, 1.0, n) / 20.0))


def filt(x, fs, order, fc, kind='lowpass'):
    """Butterworth filter that starts in the steady state of the first sample (no switch-on transient)."""
    b, a = signal.butter(order, fc / (fs / 2.0), kind)
    return signal.lfilter(b, a, x, zi=signal.lfilter_zi(b, a) * x[0])[0]


# ----------------------------------------------------------------------------------------------------------
# box and room
# ----------------------------------------------------------------------------------------------------------
def box_filter(x, fs):
    """Transmission of airborne sound from inside the board's sheet-metal box to the room: what gets out
    through the slots and the walls falls with rising frequency, the cavity adds a broad, well damped
    resonance."""
    y = filt(x, fs, 1, 5200.0)
    y = filt(y, fs, 2, 14000.0)
    y = filt(y, fs, 2, 110.0, 'highpass')
    # cavity resonance: +3.5 dB around 640 Hz, Q about 1.1 (RBJ peaking filter)
    w0 = 2.0 * math.pi * 640.0 / fs
    amp = 10.0 ** (3.5 / 40.0)
    al = math.sin(w0) / (2.0 * 1.1)
    b = np.array([1.0 + al * amp, -2.0 * math.cos(w0), 1.0 - al * amp])
    a = np.array([1.0 + al / amp, -2.0 * math.cos(w0), 1.0 - al / amp])
    return signal.lfilter(b / a[0], a / a[0], y)


def room_impulse_response(rng):
    """Stereo impulse response of the control room at SR, shape (n, 2), by the image-source method.

    The source sits on the board's wall: a baffled source that radiates into the half space, so along y the
    images lie at 2 n Ly, one per n (the source and its mirror image in its own wall are the same thing).
    The receiver is an ORTF pair aimed at the source, so the direct sound is the same unit impulse at sample
    0 in both channels. Every image source arrives with the spreading loss of its path, the reflection
    factors of the surfaces it has crossed (per octave band), air absorption and the cardioid's gain for its
    direction. Images are scattered a little more with every reflection, which stands for the furniture and
    breaks up the flutter of an ideal empty box. Returns (ir, facts)."""
    fs = OS * SR
    size = np.array(ROOM['size'])
    src = np.array(ROOM['source'])
    lis = np.array(ROOM['listener'])
    bands = ROOM['bands']
    nb = len(bands)
    beta = {k: np.sqrt(1.0 - np.array(ROOM[k])) for k in ('floor', 'ceiling', 'walls')}
    surfaces = [(beta['walls'], beta['walls']), (beta['walls'], beta['walls']), (beta['floor'], beta['ceiling'])]
    air = np.array(ROOM['air_db_per_m'])

    fwd = src - lis
    fwd[2] = 0.0
    fwd /= np.linalg.norm(fwd)
    left = np.array([-fwd[1], fwd[0], 0.0])
    ang = math.radians(ROOM['mic_angle_deg'])
    mics = [(lis + 0.5 * ROOM['mic_spacing'] * left, math.cos(ang) * fwd + math.sin(ang) * left),
            (lis - 0.5 * ROOM['mic_spacing'] * left, math.cos(ang) * fwd - math.sin(ang) * left)]

    r_max = C_AIR * ROOM['length_s'] + np.linalg.norm(src - lis) + 0.5
    per_axis = []
    for ax in range(3):
        nmax = int(math.ceil(r_max / (2.0 * size[ax]))) + 1
        if ax == 1:
            assert src[1] == 0.0
            n = np.arange(-nmax, nmax + 1)
            # crossing from 2 n Ly to the room: |n| rear walls, and |n| - 1 (n > 0) or |n| (n <= 0) board walls
            per_axis.append(((2.0 * n * size[1]).astype(float), np.where(n > 0, n - 1, -n), np.abs(n)))
        else:
            n, q = np.meshgrid(np.arange(-nmax, nmax + 1), np.array([0, 1]), indexing='ij')
            per_axis.append((((1 - 2 * q) * src[ax] + 2 * n * size[ax]).ravel().astype(float), np.abs(n - q).ravel(), np.abs(n).ravel()))
    ix, iy, iz = (g.ravel() for g in np.meshgrid(*(np.arange(len(a[0])) for a in per_axis), indexing='ij'))
    idx = (ix, iy, iz)
    pos = np.stack([per_axis[ax][0][idx[ax]] for ax in range(3)], axis=1)
    keep = np.linalg.norm(pos - lis, axis=1) < r_max
    idx = tuple(i[keep] for i in idx)
    pos = pos[keep]
    hits0 = [per_axis[ax][1][idx[ax]] for ax in range(3)]
    hits1 = [per_axis[ax][2][idx[ax]] for ax in range(3)]
    order = sum(hits0) + sum(hits1)
    direct = order == 0
    assert int(direct.sum()) == 1
    refl = np.ones((nb, len(pos)))
    for ax in range(3):
        b0, b1 = surfaces[ax]
        refl *= b0[:, None] ** hits0[ax][None, :] * b1[:, None] ** hits1[ax][None, :]
    pos = pos + rng.standard_normal(pos.shape) * np.minimum(ROOM['scatter_m'] * order, 0.2)[:, None]

    n_os = int(ROOM['length_s'] * fs)
    lead = int(0.001 * fs)
    nfft = 1 << int(math.ceil(math.log2(n_os + 2 * lead + 8192)))
    f = np.fft.rfftfreq(nfft, 1.0 / fs)
    octave = np.log2(np.maximum(f, 1e-3) / bands[0])
    window = np.zeros((nb, len(f)))
    for b in range(nb):                                  # raised-cosine crossfades between band centres
        x = np.clip(octave - b, -1.0, 1.0)
        window[b] = np.cos(0.5 * math.pi * x) ** 2
    window[0][octave < 0.0] = 1.0
    window[-1][octave > nb - 1] = 1.0

    n_out = int(ROOM['length_s'] * SR)
    out = np.zeros((n_out, 2))
    facts = {}
    for m, (mic, axis) in enumerate(mics):
        d = pos - mic
        dist = np.linalg.norm(d, axis=1)
        d_direct = float(np.linalg.norm(src - mic))
        gain_direct = 0.5 * (1.0 + float(np.dot(src - mic, axis)) / d_direct) / d_direct
        cardioid = 0.5 * (1.0 + (d @ axis) / dist)
        k = (dist - d_direct) / C_AIR * fs + lead
        i0 = np.floor(k).astype(np.int64)
        frac = k - i0
        ok = (~direct) & (i0 >= 0) & (i0 < nfft - 2)
        spectrum = np.zeros(len(f), dtype=complex)
        for b in range(nb):
            amp = cardioid * refl[b] * 10.0 ** (-air[b] * (dist - d_direct) / 20.0) / dist / gain_direct
            h = (np.bincount(i0[ok], weights=(amp * (1.0 - frac))[ok], minlength=nfft)
                 + np.bincount(i0[ok] + 1, weights=(amp * frac)[ok], minlength=nfft))
            spectrum += window[b] * np.fft.rfft(h[:nfft])
        # (a unit sample at the high rate is a pulse of 1 / OS at SR: scale so that a reflection of gain g
        # has the area of g unit samples, like the direct sound)
        y = OS * signal.resample_poly(np.fft.irfft(spectrum, nfft), 1, OS)[lead // OS:lead // OS + n_out]
        t = np.arange(n_out) / SR
        y *= np.clip((t - 0.0004) / 0.0012, 0.0, 1.0)      # nothing but the direct sound before the first reflection
        fade = int(0.04 * SR)
        y[-fade:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, fade)))
        y[0] += 1.0
        out[:, m] = y
        if m == 0:
            first = np.argsort(dist + np.where(direct, 1e9, 0.0))[:6]
            facts['first_reflections'] = [(round(float((dist[i] - d_direct) / C_AIR * 1e3), 2), int(order[i]),
                                           round(float(20.0 * math.log10(max(cardioid[i] * refl[3][i] / dist[i] / gain_direct, 1e-9))), 1))
                                          for i in first]
            facts['images'] = int(len(pos))
            facts['distance_m'] = round(d_direct, 3)
    facts.update(room_facts(out))
    return out, facts


def decay_times(h, fs):
    """Early decay time and T20 (both extrapolated to 60 dB) from the Schroeder integral of an impulse
    response (the direct sound excluded)."""
    edc = np.cumsum(h[::-1] ** 2)[::-1]
    edc_db = 10.0 * np.log10(np.maximum(edc / edc[0], 1e-12))

    def slope(lo_db, hi_db):
        sel = np.flatnonzero((edc_db <= hi_db) & (edc_db >= lo_db))
        if len(sel) < 8:
            return float('nan')
        k = np.polyfit(sel / fs, edc_db[sel], 1)[0]
        return -60.0 / k

    return slope(-10.0, 0.0), slope(-25.0, -5.0)


def room_facts(ir):
    """Numbers that describe the room response: direct to reverberant ratio, decay times, channel likeness."""
    mid = 0.5 * (ir[:, 0] + ir[:, 1])
    rest = ir.copy()
    rest[0] = 0.0
    facts = dict(direct_to_reverberant_db=round(10.0 * math.log10(2.0 / float(np.sum(rest ** 2))), 2))
    lo = int(0.002 * SR)
    edt, t20 = decay_times(rest[lo:, 0], SR)
    facts['edt_s'] = round(edt, 3)
    facts['t20_s'] = round(t20, 3)
    for fc in (250.0, 1000.0, 4000.0):
        sos = signal.butter(3, [fc / math.sqrt(2.0) / (SR / 2.0), fc * math.sqrt(2.0) / (SR / 2.0)], 'bandpass', output='sos')
        e, t = decay_times(signal.sosfilt(sos, rest[lo:, 0]), SR)
        facts['t20_%d_hz_s' % fc] = round(t, 3)
    a, b = rest[lo:, 0], rest[lo:, 1]
    facts['reverb_channel_correlation'] = round(float(np.sum(a * b) / math.sqrt(np.sum(a * a) * np.sum(b * b))), 3)
    facts['mono_sum_level_db'] = round(10.0 * math.log10(float(np.sum(mid ** 2)) / (0.5 * float(np.sum(ir ** 2)))), 2)
    return facts


# ----------------------------------------------------------------------------------------------------------
# sounds
# ----------------------------------------------------------------------------------------------------------
def decimate_mean(x, q):
    n = len(x) // q
    return x[:n * q].reshape(n, q).mean(axis=1)


def to_room(dry_os, room_ir, length_s):
    """Oversampled dry signal -> SR -> room (stereo) -> cut to length, with a short fade at both ends."""
    y = signal.resample_poly(dry_os, 1, OS)
    n = int(length_s * SR)
    out = np.stack([signal.fftconvolve(y, room_ir[:, ch])[:n] for ch in range(2)], axis=1)
    n_fade = int(0.030 * SR)
    out[-n_fade:] *= (0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, n_fade))))[:, None]
    n_in = int(LEAD_S * SR)
    out[:n_in] *= (np.linspace(0.0, 1.0, n_in, endpoint=False) ** 2)[:, None]
    return out


def relay_parts(mode, p, structures, jitter, length_s):
    """Dry pressure contributions of the radiating parts (unit gains) at OS * SR, starting LEAD_S before the
    switching instant, and the simulation record."""
    sim = simulate_relay(mode, p, RELAY_SIM_S)
    q = FS_SIM // (OS * SR)
    fs = OS * SR
    n = int(round((sim['t_contact'] - LEAD_S) * fs)) + int((length_s + 0.02) * fs)

    def full(x):
        out = np.full(n, x[-1])                          # after the simulated time the relay just holds
        out[:len(x)] = x[:n]
        return out

    seat, stop, con, net = (full(decimate_mean(sim[k], q)) for k in ('seat', 'stop', 'con', 'net'))
    # force of the moving parts on the frame; what is left of the blade's vibration when the simulated time
    # ends (a few mN) is faded out
    n_sim = int(RELAY_SIM_S * fs)
    n_fade = int(0.02 * fs)
    react = -net
    react[n_sim - n_fade:n_sim] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, n_fade)))
    react[n_sim:] = 0.0
    # the slow parts (magnetic pull, holding force) do not excite kHz modes but would leak through the
    # resonators' skirts, so only the changes drive them
    shock = filt(react, fs, 2, 250.0, 'highpass')
    hit = filt(seat + stop, fs, 2, 250.0, 'highpass')
    tap = filt(con, fs, 2, 250.0, 'highpass')
    mount = plate_mount(PLATE)
    to_plate = filt(react, fs, 1, mount['f_mount'])      # what the relay's mass lets through to the plate
    f_stiff = structures['panel'][0][0]                  # below its first mode the plate does not move as a piston
    js = jitter or {}
    parts = dict(
        thump=filt(to_plate, fs, 2, f_stiff, 'highpass'),
        panel=modal_response(to_plate, fs, structures['panel'], js.get('panel')),
        cover=modal_response(shock, fs, structures['cover'], js.get('cover')),
        frame=modal_response(shock, fs, structures['frame'], js.get('frame')),
        blades=modal_response(tap, fs, structures['blades'], js.get('blades')),
        accel=np.gradient(hit + 0.5 * tap) * fs * 1e-4,
    )
    start = max(int(round((sim['t_contact'] - LEAD_S) * fs)), 0)
    return {k: v[start:] for k, v in parts.items()}, sim


def relay_gains(structures):
    """Fixed mix gains from the nominal relay, see RELAY_MIX."""
    parts, _ = relay_parts('on', dict(RELAY), structures, None, 0.2)
    ref = float(np.abs(parts['thump']).max())
    energy = float(np.sum(parts['thump'] ** 2))
    return dict(
        thump=1.0,
        panel=math.sqrt(RELAY_MIX['panel_energy'] * energy / float(np.sum(parts['panel'] ** 2))),
        cover=RELAY_MIX['cover_peak'] * ref / float(np.abs(parts['cover']).max()),
        accel=RELAY_MIX['accel_peak'] * ref / float(np.abs(parts['accel']).max()),
        frame=RELAY_MIX['frame_peak'] * ref / float(np.abs(parts['frame']).max()),
        blades=RELAY_MIX['blades_peak'] * ref / float(np.abs(parts['blades']).max()),
    )


def relay_take(mode, rng, structures, gains, room_ir, stems=None):
    p = dict(RELAY)
    for key, tol in RELAY_TOL.items():
        p[key] *= 1.0 + tol * rng.uniform(-1.0, 1.0)
    jitter = {k: mode_jitter(rng, len(v), 0.004, 1.5) for k, v in structures.items()}
    parts, sim = relay_parts(mode, p, structures, jitter, RELAY_LENGTH_S)
    fs = OS * SR
    # the plate is a wall of the box and radiates into the room; everything else has to get out of the box
    structure_borne = gains['thump'] * parts['thump'] + gains['panel'] * parts['panel']
    airborne = sum(gains[k] * parts[k] for k in ('cover', 'accel', 'frame', 'blades'))
    if stems is not None:
        for k in ('thump', 'panel'):
            stems[k] = signal.resample_poly(gains[k] * parts[k], 1, OS)
        for k in ('cover', 'accel', 'frame', 'blades'):
            stems[k] = signal.resample_poly(box_filter(gains[k] * parts[k], fs), 1, OS)
    dry = structure_borne + box_filter(airborne, fs)
    if stems is not None:
        stems['dry'] = signal.resample_poly(dry, 1, OS)
    y = to_room(dry, room_ir, RELAY_LENGTH_S)
    t0 = sim['t_contact']

    def events(key, min_peak=0.0):
        return [(round((t - t0) * 1e3, 3), round(d * 1e6), round(pk, 1), round(j * 1e3, 3))
                for t, d, pk, j in pulses(sim[key], FS_SIM) if d < 1e-3 and pk > min_peak]

    return y, dict(contact_ms=t0 * 1e3, seat=events('seat'), stop=events('stop', 0.5), contact=events('con'))


def hertz_pulse(n, fs, t0, mass, speed, stiffness, restitution):
    """Force of a Hertzian impact: duration 2.94 (5 m / (4 k))^(2/5) v^(-1/5), half-sine^1.5 shape,
    area = momentum change m v (1 + e)."""
    tau = 2.94 * (1.25 * mass / stiffness) ** 0.4 * speed ** -0.2
    t = np.arange(n) / fs - t0
    s = np.clip(np.sin(math.pi * np.clip(t / tau, 0.0, 1.0)), 0.0, None) ** 1.5
    area = s.sum() / fs
    return s * (mass * speed * (1.0 + restitution) / area), tau


TICK = dict(mass=0.12e-3, speed=0.26, k=2.5e6, e=0.42, accel=140.0)   # pawl kg, m/s at the stop, N/m^1.5 (steel pin
TICK_TOL = dict(mass=0.05, speed=0.12, k=0.2, e=0.2, accel=0.1)       # on ABS), restitution, spring load / mass m/s^2


def tick_parts(p, structures, jitter, length_s):
    fs = OS * SR
    n = int((length_s + 0.02) * fs)
    force = np.zeros(n)
    t = LEAD_S
    v = p['speed']
    hits = []
    while v > 0.03 and len(hits) < 4:
        f, tau = hertz_pulse(n, fs, t, p['mass'], v, p['k'], p['e'])
        force += f
        hits.append((round((t - LEAD_S) * 1e3, 3), round(tau * 1e6), round(float(f.max()), 3), round(p['mass'] * v * (1 + p['e']) * 1e6, 2)))
        v *= p['e']
        t += tau + 2.0 * v / p['accel']
    mount = plate_mount(BOARD)
    to_board = filt(force, fs, 1, mount['f_mount'])
    js = jitter or {}
    parts = dict(
        thump=filt(to_board, fs, 2, structures['board'][0][0], 'highpass'),
        board=modal_response(to_board, fs, structures['board'], js.get('board')),
        case=modal_response(force, fs, structures['case'], js.get('case')),
        accel=np.gradient(force) * fs * 1e-4,
    )
    return parts, hits


def tick_gains(structures):
    parts, _ = tick_parts(dict(TICK), structures, None, 0.2)
    ref = float(np.abs(parts['thump']).max())
    energy = float(np.sum(parts['thump'] ** 2))
    return dict(
        thump=1.0,
        board=math.sqrt(TICK_MIX['board_energy'] * energy / float(np.sum(parts['board'] ** 2))),
        case=TICK_MIX['case_peak'] * ref / float(np.abs(parts['case']).max()),
        accel=TICK_MIX['accel_peak'] * ref / float(np.abs(parts['accel']).max()),
    )


def tick_take(rng, structures, gains, room_ir, stems=None):
    p = dict(TICK)
    for key, tol in TICK_TOL.items():
        p[key] *= 1.0 + tol * rng.uniform(-1.0, 1.0)
    jitter = {k: mode_jitter(rng, len(v), 0.004, 1.5) for k, v in structures.items()}
    parts, hits = tick_parts(p, structures, jitter, TICK_LENGTH_S)
    fs = OS * SR
    if stems is not None:
        for k in parts:
            stems[k] = signal.resample_poly(box_filter(gains[k] * parts[k], fs), 1, OS)
    dry = box_filter(sum(gains[k] * parts[k] for k in parts), fs)      # the module sits inside the box
    if stems is not None:
        stems['dry'] = signal.resample_poly(dry, 1, OS)
    return to_room(dry, room_ir, TICK_LENGTH_S), dict(hits=hits)


def periodic_modulator(rng, n, cycles, depth):
    """Slow fluctuation with a whole number of cycles in the loop: mean 1, RMS deviation `depth`."""
    t = np.arange(n) / n
    m = np.zeros(n)
    for c in cycles:
        m += rng.uniform(0.5, 1.0) / math.sqrt(c) * np.sin(2.0 * math.pi * (c * t + rng.uniform()))
    return 1.0 + depth * m / m.std()


def room_tone(rng):
    """The loop with its pads, shape (n, 2)."""
    n = int(ROOM_LOOP_S * SR)
    f = np.fft.rfftfreq(n, 1.0 / SR)
    fl = np.maximum(f, 1.0)
    # ventilation noise as it arrives in the room (amplitude spectrum): flat rumble below 30 Hz,
    # -9 dB/octave power slope to 300 Hz, -6 dB/octave above, no subsonics, nothing above 7 kHz
    mag = (1.0 + (fl / 30.0) ** 2) ** (-0.75) * (1.0 + (fl / 300.0) ** 2) ** (0.25)
    mag *= (fl / 16.0) ** 4 / (1.0 + (fl / 16.0) ** 4)
    mag /= 1.0 + (fl / 7000.0) ** 4
    # air diffusers add a faint broad hiss around 1.2 kHz
    mag *= 1.0 + 1.6 * np.exp(-0.5 * (np.log2(fl / 1200.0) / 0.9) ** 2)
    # axial modes of the room colour the rumble
    for length in ROOM['size']:
        for order in (1, 2, 3):
            f0 = order * C_AIR / (2.0 * length)
            qf = 9.0 + 3.0 * order
            mag *= 1.0 + (1.6 / order) / (1.0 + (2.0 * qf * (f - f0) / f0) ** 2)
    mag[0] = 0.0
    # two points 17 cm apart in a diffuse field: coherence sin(kd) / (kd)
    coherence = np.sinc(2.0 * f * ROOM['mic_spacing'] / C_AIR)
    s1 = mag * np.exp(2j * math.pi * rng.uniform(size=len(f)))
    s2 = mag * np.exp(2j * math.pi * rng.uniform(size=len(f)))
    spectra = (s1, coherence * s1 + np.sqrt(1.0 - coherence ** 2) * s2)
    # three bands that breathe independently (large eddies come and go), the same in both channels
    edges = [(0.0, 70.0), (70.0, 350.0), (350.0, 1e9)]
    noise = np.zeros((n, 2))
    for (lo, hi), depth, cycles in zip(edges, (0.16, 0.11, 0.08), ((1, 2, 3, 5, 7), (1, 2, 3, 4, 6, 9), (2, 3, 5, 8, 11))):
        wlo = 0.5 * (1.0 + np.tanh((f - lo) / max(0.12 * lo, 1e-9))) if lo > 0 else np.ones(len(f))
        whi = 0.5 * (1.0 - np.tanh((f - hi) / (0.12 * hi)))
        mod = periodic_modulator(rng, n, cycles, depth)
        for ch in range(2):
            noise[:, ch] += np.fft.irfft(spectra[ch] * wlo * whi, n) * mod
    noise /= noise.std()
    # transformer hum: magnetostriction at twice the mains frequency and its harmonics, a little of the
    # fundamental from stray-field vibration; each partial wanders slowly in level and stands a little
    # differently at the two receivers (room modes)
    t = np.arange(n) / SR
    hum = np.zeros((n, 2))
    for mult, amp in ((2, 1.0), (4, 0.42), (6, 0.2), (8, 0.07), (1, 0.14), (3, 0.06), (10, 0.03)):
        fh = mult * MAINS_HZ
        assert abs(fh * ROOM_LOOP_S - round(fh * ROOM_LOOP_S)) < 1e-9
        wander = periodic_modulator(rng, n, (1, 2, 3), 0.06)
        phase = rng.uniform()
        spread = 10.0 ** (rng.uniform(-1.5, 1.5) / 20.0)
        skew = rng.uniform(-0.04, 0.04) * mult
        hum[:, 0] += amp * spread * wander * np.sin(2.0 * math.pi * (fh * t + phase))
        hum[:, 1] += amp / spread * wander * np.sin(2.0 * math.pi * (fh * t + phase + skew))
    hum_db = -15.0                                        # under the rumble: faint
    hum *= 10.0 ** (hum_db / 20.0) / hum.std()
    loop = noise + hum
    loop *= 10.0 ** (ROOM_RMS_DBFS / 20.0) / loop.std()
    pad = int(ROOM_PAD_S * SR)
    return np.concatenate([loop[-pad:], loop, loop[:pad]]), dict(hum_rms_db_re_noise=hum_db)


# ----------------------------------------------------------------------------------------------------------
# output and measurements
# ----------------------------------------------------------------------------------------------------------
def to_int16(x, rng, dither=True):
    """Quantise to 16 bit with TPDF dither of +-1 LSB (deterministic)."""
    v = x * 32767.0
    if dither:
        v = v + rng.uniform(-0.5, 0.5, x.shape) + rng.uniform(-0.5, 0.5, x.shape)
    return np.clip(np.round(v), -32768, 32767).astype('<i2')


def write_wav(path, pcm):
    """pcm: int16, shape (frames, channels). Canonical 44 byte header."""
    channels = pcm.shape[1]
    data = np.ascontiguousarray(pcm.astype('<i2')).tobytes()
    header = (b'RIFF' + struct.pack('<I', 36 + len(data)) + b'WAVE' + b'fmt '
              + struct.pack('<IHHIIHH', 16, 1, channels, SR, SR * 2 * channels, 2 * channels, 16)
              + b'data' + struct.pack('<I', len(data)))
    with open(path, 'wb') as fh:
        fh.write(header + data)
    return len(header) + len(data)


def db(x):
    return 20.0 * math.log10(max(float(x), 1e-12))


def measure(pcm):
    """Numbers for one file, from the 16 bit samples exactly as stored (all channels)."""
    x = pcm.astype(np.float64) / 32768.0
    n = len(x)
    spec = np.abs(np.fft.rfft(x, axis=0)).sum(axis=1)
    power = (np.abs(np.fft.rfft(x, axis=0)) ** 2).sum(axis=1)
    f = np.fft.rfftfreq(n, 1.0 / SR)
    k = max(1, int(0.001 * SR))
    env = np.sqrt(np.convolve((x ** 2).mean(axis=1), np.ones(k) / k, 'same'))      # 1 ms RMS envelope
    pk = int(np.argmax(np.abs(x).max(axis=1)))

    def last_above(level_db):
        idx = np.flatnonzero(env > env.max() * 10.0 ** (level_db / 20.0))
        return float(idx[-1] / SR) if len(idx) else 0.0

    bands = {}
    for lo, hi in ((20, 125), (125, 500), (500, 2000), (2000, 8000), (8000, 20000)):
        sel = (f >= lo) & (f < hi)
        bands[f'{lo}-{hi}'] = round(10.0 * math.log10(max(float(power[sel].sum()), 1e-30) / max(float(power.sum()), 1e-30)), 1)
    a, b = x[:, 0], x[:, -1]
    return dict(
        samples=int(n),
        channels=int(x.shape[1]),
        duration_s=round(n / SR, 4),
        peak_dbfs=round(db(np.abs(x).max()), 2),
        true_peak_dbfs=round(db(np.abs(signal.resample_poly(x, 4, 1, axis=0)).max()), 2),     # between the samples
        rms_dbfs=round(db(math.sqrt(float(np.mean(x * x)))), 2),
        centroid_hz=round(float((f * spec).sum() / spec.sum()), 1),
        power_centroid_hz=round(float((f * power).sum() / power.sum()), 1),
        peak_at_ms=round(pk / SR * 1e3, 2),
        t20_ms=round(last_above(-20.0) * 1e3, 1),
        t40_ms=round(last_above(-40.0) * 1e3, 1),
        t60_ms=round(last_above(-60.0) * 1e3, 1),
        dc=round(float(np.abs(x.mean(axis=0)).max()), 6),
        channel_correlation=round(float(np.sum(a * b) / math.sqrt(np.sum(a * a) * np.sum(b * b))), 3),
        band_db=bands,
    )


def seam_report(pcm, pad, loop):
    """How well the stored room tone loops: the pads must repeat the loop, and the wrap must look like any
    other place in the signal (worst channel)."""
    out = None
    for ch in range(pcm.shape[1]):
        x = pcm[:, ch].astype(np.float64)
        head = np.abs(x[:pad] - x[loop:loop + pad]).max()            # pre-roll == end of the loop
        tail = np.abs(x[pad + loop:] - x[pad:2 * pad]).max()         # post-roll == start of the loop
        body = x[pad:pad + loop]
        step = np.abs(np.diff(body))
        curve = np.abs(np.diff(body, 2))
        r = dict(
            pad_mismatch_lsb=float(max(head, tail)),
            wrap_step_lsb=float(abs(body[0] - body[-1])),
            step_rms_lsb=float(np.sqrt(np.mean(step ** 2))), step_max_lsb=float(step.max()),
            wrap_curvature_lsb=float(max(abs(body[1] - 2 * body[0] + body[-1]), abs(body[0] - 2 * body[-1] + body[-2]))),
            curvature_rms_lsb=float(np.sqrt(np.mean(curve ** 2))), curvature_max_lsb=float(curve.max()),
        )
        if out is None:
            out = r
        else:
            for key in ('pad_mismatch_lsb', 'wrap_step_lsb', 'wrap_curvature_lsb', 'step_max_lsb', 'curvature_max_lsb'):
                out[key] = max(out[key], r[key])
            for key in ('step_rms_lsb', 'curvature_rms_lsb'):
                out[key] = min(out[key], r[key])
    return {k: round(v, 2) for k, v in out.items()}


def main(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    room_ir, room = room_impulse_response(np.random.default_rng([SEED, 0]))
    print(f"room: {room['images']} image sources, source to microphones {room['distance_m']} m; direct to reverberant "
          f"{room['direct_to_reverberant_db']} dB; EDT {room['edt_s']} s, T20 {room['t20_s']} s "
          f"(250 Hz {room['t20_250_hz_s']}, 1 kHz {room['t20_1000_hz_s']}, 4 kHz {room['t20_4000_hz_s']}); "
          f"correlation of the two channels' reverberation {room['reverb_channel_correlation']}; mono sum {room['mono_sum_level_db']} dB")
    print('  first reflections (ms after the direct sound, order, dB re direct at 1 kHz): ' + str(room['first_reflections']))
    manifest = dict(format='defcon-audio/1', generator='pipeline/audio/synth.py', seed=SEED, sample_rate=SR, bits=16, channels=2,
                    lead_s=LEAD_S, room=room, sounds={})
    report = []

    # ---- relay ----
    structures = relay_structures()
    gains = relay_gains(structures)
    mount = plate_mount(PLATE)
    print('relay structures: ' + ', '.join(f"{k} {len(v)} modes ({min(f for f, _, _ in v):.0f}-{max(f for f, _, _ in v):.0f} Hz)" for k, v in structures.items())
          + f"; back plate point impedance {mount['z']:.0f} N s/m, the relay's mass decouples above {mount['f_mount']:.0f} Hz")
    takes = {}
    for mode in ('on', 'off'):
        for i in range(RELAY_TAKES):
            rng = np.random.default_rng([SEED, 1 if mode == 'on' else 2, i])
            takes[(mode, i)] = relay_take(mode, rng, structures, gains, room_ir)
    scale = 10.0 ** (RELAY_PEAK_DBFS / 20.0) / max(np.abs(y).max() for y, _ in takes.values())
    for mode, key in (('on', 'relayOn'), ('off', 'relayOff')):
        files = []
        for i in range(RELAY_TAKES):
            y, info = takes[(mode, i)]
            name = f'relay_{mode}_{i + 1}.wav'
            pcm = to_int16(y * scale, np.random.default_rng([SEED, 11 if mode == 'on' else 12, i]))
            nbytes = write_wav(os.path.join(out_dir, name), pcm)
            m = measure(pcm)
            files.append(dict(file=name, bytes=nbytes, **m))
            report.append((name, m))
            ev = info['seat'] if mode == 'on' else info['stop']
            print(f"  {name}: contacts {'close' if mode == 'on' else 'open'} {info['contact_ms']:.2f} ms after the coil switches; "
                  f"armature impacts (ms after that, us, N, mN s): {[tuple(float(v) for v in e) for e in ev[:4]]}; contact bounces: {len(info['contact'])}"
                  + (f" at {[float(c[0]) for c in info['contact'][:6]]} ms" if mode == 'on' else ''))
        manifest['sounds'][key] = dict(files=files)

    # ---- tick ----
    tstruct = tick_structures()
    tgains = tick_gains(tstruct)
    print('tick structures: ' + ', '.join(f"{k} {len(v)} modes ({min(f for f, _, _ in v):.0f}-{max(f for f, _, _ in v):.0f} Hz)" for k, v in tstruct.items())
          + f"; the mechanism's mass decouples from the circuit board above {plate_mount(BOARD)['f_mount']:.0f} Hz")
    ticks = [tick_take(np.random.default_rng([SEED, 3, i]), tstruct, tgains, room_ir) for i in range(TICK_TAKES)]
    scale = 10.0 ** (TICK_PEAK_DBFS / 20.0) / max(np.abs(y).max() for y, _ in ticks)
    files = []
    for i, (y, info) in enumerate(ticks):
        name = f'tick_{i + 1}.wav'
        pcm = to_int16(y * scale, np.random.default_rng([SEED, 13, i]))
        nbytes = write_wav(os.path.join(out_dir, name), pcm)
        m = measure(pcm)
        files.append(dict(file=name, bytes=nbytes, **m))
        report.append((name, m))
        print(f"  {name}: impacts (ms, us, N, uN s): {info['hits']}")
    manifest['sounds']['tick'] = dict(files=files)

    # ---- room tone ----
    y, info = room_tone(np.random.default_rng([SEED, 4]))
    pcm = to_int16(y, np.random.default_rng([SEED, 14]))
    name = 'room_tone.wav'
    nbytes = write_wav(os.path.join(out_dir, name), pcm)
    m = measure(pcm)
    pad, loop = int(ROOM_PAD_S * SR), int(ROOM_LOOP_S * SR)
    seam = seam_report(pcm, pad, loop)
    report.append((name, m))
    manifest['sounds']['roomTone'] = dict(files=[dict(file=name, bytes=nbytes, **m)], loop_start_s=ROOM_PAD_S,
                                          loop_end_s=ROOM_PAD_S + ROOM_LOOP_S, mains_hz=MAINS_HZ, seam=seam, **info)

    manifest['bytes'] = sum(f['bytes'] for s in manifest['sounds'].values() for f in s['files'])
    with open(os.path.join(out_dir, 'manifest.json'), 'w') as fh:
        json.dump(manifest, fh, indent=1)
        fh.write('\n')

    print()
    print(f"{'file':<18}{'ch':>3}{'dur s':>8}{'peak dBFS':>11}{'true peak':>11}{'RMS dBFS':>10}{'centroid Hz':>13}{'(power)':>9}{'-20 dB ms':>11}{'-40 dB ms':>11}{'-60 dB ms':>11}{'L/R corr':>10}   band energy dB (20-125 / 125-500 / 500-2k / 2k-8k / 8k-20k)")
    for name, m in report:
        print(f"{name:<18}{m['channels']:>3}{m['duration_s']:>8.3f}{m['peak_dbfs']:>11.2f}{m['true_peak_dbfs']:>11.2f}{m['rms_dbfs']:>10.2f}{m['centroid_hz']:>13.1f}{m['power_centroid_hz']:>9.0f}{m['t20_ms']:>11.1f}{m['t40_ms']:>11.1f}{m['t60_ms']:>11.1f}{m['channel_correlation']:>10.3f}   "
              + ' / '.join(f"{v:.1f}" for v in m['band_db'].values()))
    print('(centroid: magnitude weighted, in brackets power weighted; -N dB ms: last time the 1 ms RMS envelope is within N dB of its maximum)')
    print()
    print('room tone loop seam (16 bit LSB, worst channel): pads differ from the loop by at most %.0f; step across the wrap %.0f '
          '(RMS step %.1f, largest %.0f); curvature across the wrap %.0f (RMS %.1f, largest %.0f)' % (
              seam['pad_mismatch_lsb'], seam['wrap_step_lsb'], seam['step_rms_lsb'], seam['step_max_lsb'],
              seam['wrap_curvature_lsb'], seam['curvature_rms_lsb'], seam['curvature_max_lsb']))
    print(f"{len(report)} files, {manifest['bytes']} bytes -> {out_dir}")


if __name__ == '__main__':
    here = os.path.dirname(os.path.abspath(__file__))
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.normpath(os.path.join(here, '..', '..', 'app', 'audio')))
