"""Layer codec shared by the bake pipeline and the web runtime.

A layer tile is a scene-linear RGB float image (linear Rec.2020, D65). It is stored as a 16-bit RGB PNG
whose code values are a log encoding of the linear values:

    code  = round(65535 * log1p(clip(v, 0, vmax) / EPS) / log1p(vmax / EPS))
    value = EPS * expm1(code / 65535 * log1p(vmax / EPS))

vmax is stored per tile in the manifest. The PNG is written by our own writer (colour type 2, bit depth 16,
adaptive row filters, a single zlib stream split into IDAT chunks) so that the browser side can decode it
with DecompressionStream('deflate') and never passes through a browser image decoder (which would reduce
the data to 8 bits and may apply colour management).
"""
import struct
import zlib

import numpy as np

EPS = 2.0 ** -12


def encode_log16(v, vmax, eps=EPS):
    k = np.log1p(vmax / eps)
    f = np.log1p(np.clip(v, 0.0, vmax).astype(np.float64) / eps) / k
    return np.round(f * 65535.0).astype(np.uint16)


def decode_log16(code, vmax, eps=EPS):
    k = np.log1p(vmax / eps)
    return (eps * np.expm1(code.astype(np.float64) / 65535.0 * k)).astype(np.float32)


def checksum(code):
    """Order-independent 32-bit checksum of the code values (cheap to recompute in JS)."""
    return int(code.astype(np.uint64).sum() % (1 << 32))


def png16_bytes(code, level=9):
    """code: H x W x 3 uint16 -> PNG file bytes."""
    h, w, c = code.shape
    assert c == 3 and code.dtype == np.uint16
    raw = code.astype(">u2").tobytes()
    cur = np.frombuffer(raw, np.uint8).reshape(h, w * 6).astype(np.int16)
    bpp = 6
    prev = np.zeros_like(cur)
    prev[1:] = cur[:-1]
    left = np.zeros_like(cur)
    left[:, bpp:] = cur[:, :-bpp]
    upleft = np.zeros_like(cur)
    upleft[:, bpp:] = prev[:, :-bpp]
    p = left + prev - upleft
    pa, pb, pc = np.abs(p - left), np.abs(p - prev), np.abs(p - upleft)
    paeth = np.where((pa <= pb) & (pa <= pc), left, np.where(pb <= pc, prev, upleft))
    cands = [cur, cur - left, cur - prev, cur - ((left + prev) >> 1), cur - paeth]
    cands = [(x & 255).astype(np.uint8) for x in cands]
    cost = np.stack([np.abs(x.view(np.int8).astype(np.int32)).sum(1) for x in cands], 0)
    pick = cost.argmin(0)
    rows = bytearray()
    for y in range(h):
        rows.append(int(pick[y]))
        rows += cands[pick[y]][y].tobytes()
    z = zlib.compress(bytes(rows), level)

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    out = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 16, 2, 0, 0, 0))
    step = 1 << 20
    for i in range(0, len(z), step):
        out += chunk(b"IDAT", z[i:i + step])
    return out + chunk(b"IEND", b"")


def read_png16(path):
    """Decode one of our PNGs back to uint16 codes (independent implementation of the JS decoder)."""
    data = open(path, "rb").read()
    pos, idat, w, h = 8, b"", 0, 0
    while pos < len(data):
        ln = struct.unpack(">I", data[pos:pos + 4])[0]
        t = data[pos + 4:pos + 8]
        if t == b"IHDR":
            w, h, depth, ctype = struct.unpack(">IIBB", data[pos + 8:pos + 18])
            assert depth == 16 and ctype == 2
        elif t == b"IDAT":
            idat += data[pos + 8:pos + 8 + ln]
        pos += 12 + ln
    raw = np.frombuffer(zlib.decompress(idat), np.uint8).reshape(h, w * 6 + 1)
    out = np.zeros((h, w * 6), np.uint8)
    bpp = 6
    for y in range(h):
        f = raw[y, 0]
        line = raw[y, 1:].astype(np.int32)
        up = out[y - 1].astype(np.int32) if y else np.zeros(w * 6, np.int32)
        if f == 0:
            res = line
        elif f == 2:
            res = (line + up) & 255
        else:
            res = np.zeros(w * 6, np.int32)
            for x in range(w * 6):
                a = res[x - bpp] if x >= bpp else 0
                b = up[x]
                c = up[x - bpp] if x >= bpp else 0
                if f == 1:
                    pr = a
                elif f == 3:
                    pr = (a + b) >> 1
                else:
                    pp = a + b - c
                    qa, qb, qc = abs(pp - a), abs(pp - b), abs(pp - c)
                    pr = a if (qa <= qb and qa <= qc) else (b if qb <= qc else c)
                res[x] = (line[x] + pr) & 255
        out[y] = res.astype(np.uint8)
    return out.reshape(h, w, 3, 2).astype(np.uint16) @ np.array([256, 1], np.uint16)
