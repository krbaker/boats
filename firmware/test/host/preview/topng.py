#!/usr/bin/env python3
"""Convert the preview's raw RGB565 frames to PNG.

    topng.py frame.raw frame.png [W H]   (W x H; square if not given)

A square frame is a round screen: outside the circle is blacked out.
"""
import struct
import sys
import zlib

def to_png(src, dst, W=None, H=None):
    px = open(src, "rb").read()
    if W is None:
        W = H = int(round((len(px) / 2) ** 0.5))
    rr = (W / 2) ** 2
    raw = bytearray()
    for y in range(H):
        raw.append(0)
        for x in range(W):
            v, = struct.unpack_from("<H", px, (y * W + x) * 2)
            if W == H and (x - W / 2 + .5) ** 2 + (y - H / 2 + .5) ** 2 > rr:
                raw += b"\0\0\0"
            else:
                raw += bytes(((v >> 8) & 0xF8, (v >> 3) & 0xFC, (v << 3) & 0xF8))

    def chunk(t, c):
        return struct.pack(">I", len(c)) + t + c + struct.pack(">I", zlib.crc32(t + c))
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b""))
    open(dst, "wb").write(png)


if __name__ == "__main__":
    to_png(sys.argv[1], sys.argv[2], *(int(a) for a in sys.argv[3:5]))
