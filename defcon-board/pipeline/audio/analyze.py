#!/usr/bin/env python
"""Independent measurement of the sound assets in app/audio/ ("listening with numbers").

Usage:  analyze.py [audio_dir] [--json out.json | --json -] [--quiet]

(--json - writes the report as JSON to standard output instead of the tables.)

Reads every WAV file named in <audio_dir>/manifest.json with its own RIFF reader (nothing is imported from
synth.py, so this does not grade the generator with the generator's own code) and reports, per file:

    format (sample rate, bits, channels), duration, sample peak and true peak (4x oversampled), RMS, crest
    factor, DC offset, spectral centroid (magnitude and power weighted), band energies, A-weighted level
    (whole file and the largest 125 ms "fast" value), where the energy sits in time, first / last sample

and for the groups:

    relay / tick takes   how different the takes are (largest normalised cross-correlation between two takes,
                         spread of peak level and centroid), number of separate impacts in the first 8 ms,
                         the strongest decaying partials of the ring (frequency, decay time)
    room tone            the loop seam: the pre-roll and post-roll must repeat the loop; the step, the
                         curvature and the short-time high-frequency energy across the wrap are compared with
                         their distribution everywhere else in the loop; hum partials against the noise floor;
                         level stability over the loop

Exit status 1 when a hard requirement of docs/RUNTIME_SPEC.md section 8 is violated (48 kHz, 16 bit, peak
below -3 dBFS, not silent, bounded length, takes that differ, a seam that cannot be told from any other place
in the loop). numpy and scipy only.
"""
import json
import math
import os
import struct
import sys

import numpy as np
from scipy import signal

PEAK_LIMIT_DBFS = -3.0
# Two takes count as the same sound when one explains the other down to this residual (correlation 0.9987).
TAKE_RESIDUAL_MIN_DB = -26.0
# ... or when no third-octave band differs by at least this much between any two takes.
TAKE_BAND_SPREAD_MIN_DB = 1.0
SR_REQUIRED = 48000
BITS_REQUIRED = 16


def db(x):
    return 20.0 * math.log10(max(float(x), 1e-12))


def read_wav(path):
    """Own RIFF reader: returns (sample rate, bits, int samples as float64 array (frames, channels), facts)."""
    data = open(path, 'rb').read()
    if data[:4] != b'RIFF' or data[8:12] != b'WAVE':
        raise ValueError('not a RIFF/WAVE file')
    riff_size = struct.unpack('<I', data[4:8])[0]
    pos, fmt, pcm = 12, None, None
    chunks = []
    while pos + 8 <= len(data):
        cid = data[pos:pos + 4]
        size = struct.unpack('<I', data[pos + 4:pos + 8])[0]
        chunks.append(cid.decode('latin1'))
        body = data[pos + 8:pos + 8 + size]
        if cid == b'fmt ':
            tag, ch, sr, byte_rate, align, bits = struct.unpack('<HHIIHH', body[:16])
            fmt = dict(tag=tag, channels=ch, sample_rate=sr, byte_rate=byte_rate, block_align=align, bits=bits)
        elif cid == b'data':
            pcm = body
            data_size = size
        pos += 8 + size + (size & 1)
    if fmt is None or pcm is None:
        raise ValueError('fmt or data chunk missing')
    if fmt['tag'] != 1:
        raise ValueError('not linear PCM (format tag %d)' % fmt['tag'])
    if fmt['bits'] != 16:
        raise ValueError('%d bit samples' % fmt['bits'])
    x = np.frombuffer(pcm, '<i2').reshape(-1, fmt['channels']).astype(np.float64)
    facts = dict(chunks=chunks, riff_size_ok=(riff_size == len(data) - 8), data_size_ok=(data_size == len(pcm)),
                 byte_rate_ok=(fmt['byte_rate'] == fmt['sample_rate'] * fmt['block_align']),
                 block_align_ok=(fmt['block_align'] == fmt['channels'] * 2), file_bytes=len(data))
    return fmt['sample_rate'], fmt['bits'], x, facts


def a_weighting_sos(fs):
    """A-weighting (IEC 61672 analogue prototype, bilinear transform), 0 dB at 1 kHz."""
    f1, f2, f3, f4 = 20.598997, 107.65265, 737.86223, 12194.217
    zeros = [0.0, 0.0, 0.0, 0.0]
    poles = [-2 * math.pi * f1] * 2 + [-2 * math.pi * f4] * 2 + [-2 * math.pi * f2, -2 * math.pi * f3]
    z, p, k = signal.bilinear_zpk(zeros, poles, 1.0, fs)
    sos = signal.zpk2sos(z, p, k)
    w, h = signal.sosfreqz(sos, worN=[1000.0], fs=fs)
    sos[0, :3] /= abs(h[0])
    return sos


def spectrum_facts(x, fs):
    """Centroids and band energies from the summed channel spectra of the whole file."""
    mag = np.abs(np.fft.rfft(x, axis=0))
    f = np.fft.rfftfreq(len(x), 1.0 / fs)
    m = mag.sum(axis=1)
    p = (mag ** 2).sum(axis=1)
    bands = {}
    for lo, hi in ((20, 125), (125, 500), (500, 2000), (2000, 8000), (8000, 20000)):
        sel = (f >= lo) & (f < hi)
        bands['%d-%d' % (lo, hi)] = round(10.0 * math.log10(max(float(p[sel].sum()), 1e-30) / max(float(p.sum()), 1e-30)), 1)
    return dict(centroid_hz=float((f * m).sum() / m.sum()), power_centroid_hz=float((f * p).sum() / p.sum()), band_db=bands)


def measure(path):
    fs, bits, xi, facts = read_wav(path)
    x = xi / 32768.0
    n, ch = x.shape
    out = dict(sample_rate=fs, bits=bits, channels=ch, samples=n, duration_s=n / fs, **facts)
    peak = float(np.abs(x).max())
    out['peak_dbfs'] = db(peak)
    out['peak_code'] = int(np.abs(xi).max())
    out['true_peak_dbfs'] = db(np.abs(signal.resample_poly(x, 4, 1, axis=0)).max())
    rms = math.sqrt(float(np.mean(x * x)))
    out['rms_dbfs'] = db(rms)
    out['crest_db'] = db(peak) - db(rms)
    out['dc'] = float(np.abs(x.mean(axis=0)).max())
    out.update(spectrum_facts(x, fs))
    # A-weighted level: whole file, and the largest value of a 125 ms exponential ("fast") average
    xa = signal.sosfilt(a_weighting_sos(fs), x, axis=0)
    out['a_weighted_rms_dbfs'] = db(math.sqrt(float(np.mean(xa * xa))))
    alpha = 1.0 - math.exp(-1.0 / (0.125 * fs))
    fast = signal.lfilter([alpha], [1.0, alpha - 1.0], (xa * xa).mean(axis=1))
    out['a_weighted_fast_max_dbfs'] = 10.0 * math.log10(max(float(fast.max()), 1e-24))
    # where the energy sits: time of the peak, and the times by which 50 / 90 / 99 / 99.9 % have arrived
    e = np.cumsum((x * x).sum(axis=1))
    e /= e[-1]
    out['peak_at_ms'] = float(np.argmax(np.abs(x).max(axis=1)) / fs * 1e3)
    for q in (0.5, 0.9, 0.99, 0.999):
        out['energy_%s_ms' % str(q * 100).rstrip('0').rstrip('.')] = float(np.searchsorted(e, q) / fs * 1e3)
    k = max(1, int(0.001 * fs))
    env = np.sqrt(np.convolve((x * x).mean(axis=1), np.ones(k) / k, 'same'))
    for level in (20, 40, 60):
        idx = np.flatnonzero(env > env.max() * 10.0 ** (-level / 20.0))
        out['last_within_%d_db_ms' % level] = float(idx[-1] / fs * 1e3) if len(idx) else 0.0
    out['first_sample_code'] = int(np.abs(xi[0]).max())
    out['last_sample_code'] = int(np.abs(xi[-1]).max())
    out['tail_rms_dbfs'] = db(math.sqrt(float(np.mean(x[-int(0.01 * fs):] ** 2))))
    out['channel_correlation'] = float(np.sum(x[:, 0] * x[:, -1]) / math.sqrt(np.sum(x[:, 0] ** 2) * np.sum(x[:, -1] ** 2)))
    return out, x


def impacts(x, fs, window_ms=8.0):
    """Separate impacts at the start of an impact sound: maxima of the 0.1 ms envelope of the signal above
    1.5 kHz that stand at least 6 dB above the valley before them. Returns [(ms, dB re the largest), ...]."""
    mid = x.mean(axis=1)
    sos = signal.butter(4, 1500.0 / (fs / 2.0), 'highpass', output='sos')
    hp = signal.sosfiltfilt(sos, mid)
    k = max(1, int(0.0001 * fs))
    env = np.sqrt(np.convolve(hp * hp, np.ones(k) / k, 'same'))[:int(window_ms * 1e-3 * fs)]
    if env.max() <= 0:
        return []
    peaks, _ = signal.find_peaks(env, prominence=env.max() * 0.25, distance=max(1, int(0.00025 * fs)))
    return [(round(float(i / fs * 1e3), 2), round(db(env[i] / env.max()), 1)) for i in peaks]


def ring_partials(x, fs, count=5):
    """The strongest narrow partials after the impact (5 ... 60 ms) and their decay: [(Hz, T60 ms), ...]."""
    mid = x.mean(axis=1)
    a, b = int(0.005 * fs), int(0.060 * fs)
    seg = mid[a:b] * np.hanning(b - a)
    nfft = 1 << 15
    spec = np.abs(np.fft.rfft(seg, nfft))
    f = np.fft.rfftfreq(nfft, 1.0 / fs)
    sel = (f > 1500.0) & (f < 16000.0)
    idx, _ = signal.find_peaks(np.where(sel, spec, 0.0), distance=int(120.0 / (fs / nfft)))
    idx = sorted(idx, key=lambda i: -spec[i])[:count]
    out = []
    for i in sorted(idx):
        f0 = float(f[i])
        sos = signal.butter(2, [(f0 * 0.97) / (fs / 2.0), (f0 * 1.03) / (fs / 2.0)], 'bandpass', output='sos')
        band = signal.sosfiltfilt(sos, mid)
        env = np.abs(signal.hilbert(band))
        t0, t1 = int(0.006 * fs), int(0.045 * fs)
        y = 20.0 * np.log10(np.maximum(env[t0:t1], 1e-9))
        slope = np.polyfit(np.arange(t1 - t0) / fs, y, 1)[0]
        out.append((round(f0), round(-60.0 / slope * 1e3) if slope < -1.0 else None))
    return out


def _correlation(a, b, lag):
    """Largest normalised cross-correlation of two signals over lags of +-lag samples."""
    n = min(len(a), len(b))
    c = signal.fftconvolve(a[:n], b[:n][::-1], 'full')
    return float(np.abs(c[n - 1 - lag:n + lag]).max() / math.sqrt(np.sum(a[:n] ** 2) * np.sum(b[:n] ** 2)))


def take_similarity(signals, fs):
    """How much the takes of one sound differ from each other.

    correlation      normalised cross-correlation of the whole files (any lag within +-2 ms), over all pairs.
                     1 means the same sound up to level and a small shift.
    residual_db      for the most similar pair: level of what remains after the best fit of one take has been
                     taken away from the other, relative to the take, 10 log10(1 - r^2). This is the part of
                     the sound that is NOT a repeat.
    early_hf         the same correlation for the first 12 ms above 1.5 kHz only (the impacts themselves:
                     their number, spacing and strength), lags within +-0.5 ms.
    band_spread_db   third-octave band levels 125 Hz .. 16 kHz: largest difference between two takes in one band.
    """
    mono = [x.mean(axis=1) for x in signals]
    sos = signal.butter(4, 1500.0 / (fs / 2.0), 'highpass', output='sos')
    early = [signal.sosfiltfilt(sos, m)[:int(0.012 * fs)] for m in mono]
    full, hf = [], []
    for i in range(len(mono)):
        for j in range(i + 1, len(mono)):
            full.append(_correlation(mono[i], mono[j], int(0.002 * fs)))
            hf.append(_correlation(early[i], early[j], int(0.0005 * fs)))
    bands = []
    for m in mono:
        power = np.abs(np.fft.rfft(m)) ** 2
        f = np.fft.rfftfreq(len(m), 1.0 / fs)
        row, fc = [], 125.0
        while fc < 16500.0:
            lo, hi = fc / 2.0 ** (1.0 / 6.0), fc * 2.0 ** (1.0 / 6.0)
            row.append(10.0 * math.log10(float(power[(f >= lo) & (f < hi)].sum()) + 1e-30))
            fc *= 2.0 ** (1.0 / 3.0)
        bands.append(row)
    bands = np.array(bands)
    spread = bands.max(axis=0) - bands.min(axis=0)
    r_max = max(full)
    return dict(
        correlation=dict(min=min(full), mean=float(np.mean(full)), max=r_max),
        residual_db=10.0 * math.log10(max(1.0 - r_max * r_max, 1e-12)),
        early_hf=dict(min=min(hf), mean=float(np.mean(hf)), max=max(hf)),
        band_spread_db=float(spread.max()),
        band_spread_at_hz=float(125.0 * 2.0 ** (int(spread.argmax()) / 3.0)),
    )


def seam(x, fs, loop_start_s, loop_end_s):
    """Loop seam of the room tone, measured on the stored samples (unit: 16 bit LSB), worst channel."""
    a, b = int(round(loop_start_s * fs)), int(round(loop_end_s * fs))
    n = len(x)
    xi = x * 32768.0
    pad_pre, pad_post = a, n - b
    loop = xi[a:b]
    out = dict(loop_samples=b - a, pre_roll_samples=pad_pre, post_roll_samples=pad_post)
    # the pre-roll must be the end of the loop and the post-roll its beginning (then the loop is periodic and
    # the wrap is an ordinary place in the signal)
    out['pre_roll_mismatch_lsb'] = float(np.abs(xi[:pad_pre] - loop[len(loop) - pad_pre:]).max()) if pad_pre else None
    out['post_roll_mismatch_lsb'] = float(np.abs(xi[b:] - loop[:pad_post]).max()) if pad_post else None
    wrapped = np.concatenate([loop[-2:], loop[:2]])                    # ..., last-1, last | first, first+1
    step = np.abs(np.diff(loop, axis=0))
    curv = np.abs(np.diff(loop, 2, axis=0))
    out['wrap_step_lsb'] = float(np.abs(wrapped[2] - wrapped[1]).max())
    out['step_rms_lsb'] = float(np.sqrt(np.mean(step ** 2)))
    out['step_p999_lsb'] = float(np.percentile(step, 99.9))
    out['wrap_curvature_lsb'] = float(max(np.abs(wrapped[2] - 2 * wrapped[1] + wrapped[0]).max(),
                                          np.abs(wrapped[3] - 2 * wrapped[2] + wrapped[1]).max()))
    out['curvature_rms_lsb'] = float(np.sqrt(np.mean(curv ** 2)))
    out['curvature_p999_lsb'] = float(np.percentile(curv, 99.9))
    # click detector: energy above 3 kHz in 2 ms windows of the loop played twice in a row; a click at the wrap
    # would stand out of the distribution of all other windows
    twice = np.concatenate([loop, loop])
    sos = signal.butter(4, 3000.0 / (fs / 2.0), 'highpass', output='sos')
    hp = signal.sosfiltfilt(sos, twice, axis=0)
    k = int(0.002 * fs)
    e = (hp ** 2).sum(axis=1)
    win = np.convolve(e, np.ones(k) / k, 'valid')
    centre = len(loop) - k // 2
    at_wrap = float(win[centre - k:centre + k].max())
    rest = np.concatenate([win[k:centre - 2 * k], win[centre + 2 * k:len(win) - k]])
    out['wrap_hf_energy_db_re_median'] = 10.0 * math.log10(at_wrap / float(np.median(rest)))
    out['hf_energy_p999_db_re_median'] = 10.0 * math.log10(float(np.percentile(rest, 99.9)) / float(np.median(rest)))
    out['hf_energy_max_db_re_median'] = 10.0 * math.log10(float(rest.max()) / float(np.median(rest)))
    return out


def tone_facts(x, fs, loop_start_s, loop_end_s, mains_hz):
    """Hum partials against the noise around them, share of the rumble, level stability over the loop."""
    a, b = int(round(loop_start_s * fs)), int(round(loop_end_s * fs))
    loop = x[a:b].mean(axis=1)
    n = len(loop)
    spec = np.abs(np.fft.rfft(loop)) / n * 2.0
    f = np.fft.rfftfreq(n, 1.0 / fs)
    out = dict(hum=[])
    for mult in (1, 2, 3, 4, 6, 8):
        f0 = mult * mains_hz
        i = int(round(f0 * n / fs))
        line = float(np.sqrt(np.sum(spec[i - 2:i + 3] ** 2) / 2.0))                      # RMS of the partial
        near = np.concatenate([spec[i - 60:i - 6], spec[i + 7:i + 61]])
        noise_1hz = float(np.sqrt(np.mean(near ** 2) / 2.0) * math.sqrt(n / fs))         # noise RMS in 1 Hz
        out['hum'].append((round(f0), round(db(line), 1), round(db(line) - db(noise_1hz), 1)))
    p = spec ** 2
    out['share_below_125_hz_db'] = 10.0 * math.log10(float(p[f < 125].sum()) / float(p.sum()))
    out['share_below_30_hz_db'] = 10.0 * math.log10(max(float(p[f < 30].sum()), 1e-30) / float(p.sum()))
    k = int(0.5 * fs)
    levels = [db(math.sqrt(float(np.mean(loop[i:i + k] ** 2)))) for i in range(0, n - k + 1, k)]
    out['level_min_max_db'] = (round(min(levels), 2), round(max(levels), 2))
    return out


def main(argv):
    json_out = None
    quiet = False
    args = []
    it = iter(argv)
    for a in it:
        if a == '--json':
            json_out = next(it, None)
            if json_out is None:
                print('--json needs a file name')
                return 2
        elif a == '--quiet':
            quiet = True
        elif a.startswith('--'):
            print('unknown option ' + a)
            return 2
        else:
            args.append(a)
    here = os.path.dirname(os.path.abspath(__file__))
    audio_dir = args[0] if args else os.path.normpath(os.path.join(here, '..', '..', 'app', 'audio'))
    manifest = json.load(open(os.path.join(audio_dir, 'manifest.json')))
    problems = []
    report = dict(dir=audio_dir, files={}, groups={})

    def check(ok, text):
        if not ok:
            problems.append(text)

    rows = []
    for key, sound in manifest['sounds'].items():
        sigs = []
        for entry in sound['files']:
            name = entry['file']
            m, x = measure(os.path.join(audio_dir, name))
            report['files'][name] = m
            sigs.append(x)
            rows.append((name, m))
            check(m['sample_rate'] == SR_REQUIRED, '%s: sample rate %d' % (name, m['sample_rate']))
            check(m['bits'] == BITS_REQUIRED, '%s: %d bit' % (name, m['bits']))
            check(m['riff_size_ok'] and m['data_size_ok'] and m['byte_rate_ok'] and m['block_align_ok'], '%s: inconsistent RIFF header' % name)
            check(m['peak_dbfs'] < PEAK_LIMIT_DBFS, '%s: sample peak %.2f dBFS is not below %.1f' % (name, m['peak_dbfs'], PEAK_LIMIT_DBFS))
            check(m['true_peak_dbfs'] < PEAK_LIMIT_DBFS, '%s: true peak %.2f dBFS is not below %.1f' % (name, m['true_peak_dbfs'], PEAK_LIMIT_DBFS))
            check(m['rms_dbfs'] > -60.0, '%s: silent (RMS %.1f dBFS)' % (name, m['rms_dbfs']))
            check(m['dc'] < 0.005, '%s: DC offset %.4f' % (name, m['dc']))
            check(m['file_bytes'] == entry.get('bytes', m['file_bytes']), '%s: size differs from the manifest' % name)
            # the generator's own numbers must agree with this independent measurement
            for field, tol in (('peak_dbfs', 0.02), ('rms_dbfs', 0.02), ('true_peak_dbfs', 0.05), ('centroid_hz', 1.0), ('duration_s', 1e-4)):
                if field in entry:
                    check(abs(entry[field] - m[field]) <= tol, '%s: manifest %s %.3f, measured %.3f' % (name, field, entry[field], m[field]))
        group = dict()
        if key != 'roomTone':
            # an impact sound: short, starts and ends in silence, takes differ
            limit_s = 0.6
            for entry, x in zip(sound['files'], sigs):
                m = report['files'][entry['file']]
                check(m['duration_s'] <= limit_s, '%s: %.2f s long' % (entry['file'], m['duration_s']))
                check(m['first_sample_code'] <= 8, '%s: starts at code %d (click)' % (entry['file'], m['first_sample_code']))
                check(m['last_sample_code'] <= 8, '%s: ends at code %d (click)' % (entry['file'], m['last_sample_code']))
                check(m['peak_at_ms'] < 10.0, '%s: peak %.1f ms after the start' % (entry['file'], m['peak_at_ms']))
                check(m['energy_99_ms'] < 250.0, '%s: 99 %% of the energy only after %.0f ms' % (entry['file'], m['energy_99_ms']))
                m['impacts'] = impacts(x, m['sample_rate'])
                m['ring'] = ring_partials(x, m['sample_rate'])
            group['takes'] = len(sigs)
            sim = take_similarity(sigs, report['files'][sound['files'][0]['file']]['sample_rate'])
            group['similarity'] = sim
            group['max_take_correlation'] = sim['correlation']['max']
            peaks = [report['files'][e['file']]['peak_dbfs'] for e in sound['files']]
            cents = [report['files'][e['file']]['centroid_hz'] for e in sound['files']]
            group['peak_spread_db'] = max(peaks) - min(peaks)
            group['centroid_spread_hz'] = max(cents) - min(cents)
            check(len(sigs) >= 3, '%s: only %d takes' % (key, len(sigs)))
            # Takes of one mechanism are meant to be alike (same parts, same room) but must not be repeats:
            # the most similar pair has to differ by more than a residual of TAKE_RESIDUAL_MIN_DB, and the
            # spectra have to differ by at least TAKE_BAND_SPREAD_MIN_DB in some third-octave band.
            check(sim['residual_db'] > TAKE_RESIDUAL_MIN_DB, '%s: two takes are nearly identical (correlation %.4f, residual %.1f dB)' % (
                key, sim['correlation']['max'], sim['residual_db']))
            check(sim['band_spread_db'] >= TAKE_BAND_SPREAD_MIN_DB, '%s: the takes have the same spectrum (largest band difference %.2f dB)' % (
                key, sim['band_spread_db']))
        else:
            name = sound['files'][0]['file']
            m = report['files'][name]
            ls, le = sound['loop_start_s'], sound['loop_end_s']
            s = seam(sigs[0], m['sample_rate'], ls, le)
            group['seam'] = s
            group['tone'] = tone_facts(sigs[0], m['sample_rate'], ls, le, sound.get('mains_hz', 60.0))
            check(le - ls >= 4.0, 'room tone: loop of only %.1f s' % (le - ls))
            check(s['pre_roll_mismatch_lsb'] is not None and s['pre_roll_mismatch_lsb'] <= 4.0, 'room tone: the pre-roll does not repeat the end of the loop')
            check(s['post_roll_mismatch_lsb'] is not None and s['post_roll_mismatch_lsb'] <= 4.0, 'room tone: the post-roll does not repeat the start of the loop')
            check(s['wrap_step_lsb'] <= s['step_p999_lsb'], 'room tone: step across the wrap %.0f LSB (99.9 %% of all steps are below %.0f)' % (s['wrap_step_lsb'], s['step_p999_lsb']))
            check(s['wrap_curvature_lsb'] <= s['curvature_p999_lsb'], 'room tone: curvature across the wrap %.0f LSB (99.9 %% below %.0f)' % (s['wrap_curvature_lsb'], s['curvature_p999_lsb']))
            check(s['wrap_hf_energy_db_re_median'] <= s['hf_energy_p999_db_re_median'], 'room tone: high-frequency energy at the wrap stands out (%.1f dB re median)' % s['wrap_hf_energy_db_re_median'])
            check(m['crest_db'] < 20.0, 'room tone: crest factor %.1f dB (not a steady noise)' % m['crest_db'])
        report['groups'][key] = group

    report['problems'] = problems
    if json_out == '-':
        json.dump(report, sys.stdout, indent=1)
        sys.stdout.write('\n')
        return 1 if problems else 0
    if not quiet:
        print('%-17s %2s %6s %7s %8s %8s %8s %6s %9s %8s %8s %8s %8s %7s' % (
            'file', 'ch', 'Hz', 'dur s', 'peak', 'truepk', 'RMS', 'crest', 'centroid', '(power)', 'A rms', 'A fast', 'tail', 'L/R'))
        for name, m in rows:
            print('%-17s %2d %6d %7.3f %8.2f %8.2f %8.2f %6.1f %9.1f %8.0f %8.1f %8.1f %8.1f %7.3f' % (
                name, m['channels'], m['sample_rate'], m['duration_s'], m['peak_dbfs'], m['true_peak_dbfs'], m['rms_dbfs'], m['crest_db'],
                m['centroid_hz'], m['power_centroid_hz'], m['a_weighted_rms_dbfs'], m['a_weighted_fast_max_dbfs'], m['tail_rms_dbfs'], m['channel_correlation']))
        print('(levels in dBFS; centroid in Hz, magnitude weighted and power weighted; A fast: largest 125 ms A-weighted level; tail: RMS of the last 10 ms)')
        print()
        for name, m in rows:
            if 'impacts' in m:
                print('%-17s peak at %5.2f ms; 50/90/99/99.9 %% of the energy by %5.1f / %5.1f / %5.1f / %5.1f ms; within 20/40/60 dB of the maximum until %5.1f / %5.1f / %5.1f ms' % (
                    name, m['peak_at_ms'], m['energy_50_ms'], m['energy_90_ms'], m['energy_99_ms'], m['energy_99.9_ms'],
                    m['last_within_20_db_ms'], m['last_within_40_db_ms'], m['last_within_60_db_ms']))
                print('%-17s impacts above 1.5 kHz in the first 8 ms (ms, dB): %s; ring partials (Hz, T60 ms): %s; bands %s' % (
                    '', m['impacts'], m['ring'], ' / '.join('%.1f' % v for v in m['band_db'].values())))
        print()
        for key, g in report['groups'].items():
            if 'takes' in g:
                sim = g['similarity']
                print('%s: %d takes, peak levels spread over %.2f dB, centroids over %.0f Hz' % (
                    key, g['takes'], g['peak_spread_db'], g['centroid_spread_hz']))
                print('  correlation between two takes: min %.3f, mean %.3f, max %.3f; the most similar pair differs by a residual of %.1f dB re the take' % (
                    sim['correlation']['min'], sim['correlation']['mean'], sim['correlation']['max'], sim['residual_db']))
                print('  first 12 ms above 1.5 kHz: correlation min %.3f, mean %.3f, max %.3f; third-octave band levels differ by up to %.1f dB (at %.0f Hz)' % (
                    sim['early_hf']['min'], sim['early_hf']['mean'], sim['early_hf']['max'], sim['band_spread_db'], sim['band_spread_at_hz']))
            else:
                s, t = g['seam'], g['tone']
                print('%s: loop of %d samples, pre-roll %d, post-roll %d' % (key, s['loop_samples'], s['pre_roll_samples'], s['post_roll_samples']))
                print('  pre-roll vs end of loop: max difference %.0f LSB; post-roll vs start of loop: %.0f LSB' % (s['pre_roll_mismatch_lsb'], s['post_roll_mismatch_lsb']))
                print('  step across the wrap %.0f LSB (all steps: RMS %.1f, 99.9 %% below %.0f)' % (s['wrap_step_lsb'], s['step_rms_lsb'], s['step_p999_lsb']))
                print('  curvature across the wrap %.0f LSB (all: RMS %.1f, 99.9 %% below %.0f)' % (s['wrap_curvature_lsb'], s['curvature_rms_lsb'], s['curvature_p999_lsb']))
                print('  energy above 3 kHz in 2 ms windows, dB re median: at the wrap %.1f, elsewhere 99.9 %% below %.1f, maximum %.1f' % (
                    s['wrap_hf_energy_db_re_median'], s['hf_energy_p999_db_re_median'], s['hf_energy_max_db_re_median']))
                print('  hum partials (Hz, dBFS, dB above the noise in 1 Hz): %s' % t['hum'])
                print('  energy below 125 Hz %.1f dB, below 30 Hz %.1f dB re total; level in 0.5 s windows %.2f ... %.2f dBFS' % (
                    t['share_below_125_hz_db'], t['share_below_30_hz_db'], t['level_min_max_db'][0], t['level_min_max_db'][1]))
        print()
        print('%d files; %s' % (len(rows), 'all requirements met' if not problems else '%d problem(s):' % len(problems)))
        for p in problems:
            print('  - ' + p)
    if json_out:
        with open(json_out, 'w') as fh:
            json.dump(report, fh, indent=1)
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
