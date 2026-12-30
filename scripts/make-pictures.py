#!/usr/bin/env python3
"""Compute the two pictures the weather is drawn with. Both are plain arithmetic, from no other source.

  noise.png        three channels of smooth noise that repeats at its edges, for clouds, gusts and fog
  scene/plain.png  stands in for a photo's map of sky (red) and nearness (green) when a photo
                   has none: no sky, and land that recedes towards the top
"""
import math
from pathlib import Path
import random
import struct
import sys
import zlib

SIZE = 256
OCTAVES = ((4, 0.6), (8, 1.0), (16, 0.75), (32, 0.42), (64, 0.24))      # cells across, weight
SEEDS = (11, 13, 30)


def write(path, width, rows):
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))
    header = struct.pack(">IIBBBBB", width, len(rows), 8, 2, 0, 0, 0)
    # Each row as its difference from the one above, which packs far better.
    above = [bytes(3 * width), *map(bytes, rows)]
    pixels = b"".join(b"\2" + bytes((v - u) & 255 for u, v in zip(*pair)) for pair in zip(above, above[1:]))
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(pixels, 9)) + chunk(b"IEND", b""))


def cubic(a, b, c, d, t):
    return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)))


def channel(seed):
    """Random values on ever finer grids, joined smoothly and added up."""
    dice = random.Random(seed)
    total = [[0.0] * SIZE for _ in range(SIZE)]
    for cells, weight in OCTAVES:
        grid = [[dice.random() - 0.5 for _ in range(cells)] for _ in range(cells)]
        step = [divmod(i * cells / SIZE, 1) for i in range(SIZE)]
        across = [[cubic(*(row[(int(i) + k) % cells] for k in (-1, 0, 1, 2)), t) for i, t in step] for row in grid]
        for line, (i, t) in zip(total, step):
            a, b, c, d = (across[(int(i) + k) % cells] for k in (-1, 0, 1, 2))
            for x in range(SIZE):
                line[x] += weight * cubic(a[x], b[x], c[x], d[x], t)
    order = sorted(v for line in total for v in line)
    low, high = order[len(order) // 100], order[-len(order) // 100]
    return [[round(255 * min(1, max(0, (v - low) / (high - low)))) for v in line] for line in total]


def main():
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
    (out / "scene").mkdir(parents=True, exist_ok=True)
    layers = [channel(seed) for seed in SEEDS]
    write(out / "noise.png", SIZE, [[v for pixel in zip(*rows) for v in pixel] for rows in zip(*layers)])
    near = [round(255 * 0.03 * math.pow(10, y / 63)) for y in range(64)]
    write(out / "scene/plain.png", 16, [[0, v, 0] * 16 for v in near])


main()
