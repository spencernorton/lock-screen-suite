#!/usr/bin/env python3
"""The wallpaper of the demonstration: a made-up valley, computed. wallpaper.py OUT.png"""
import sys

import numpy as np
from PIL import Image

W, H = 1920, 1200
rng = np.random.default_rng(7)


def ridge(cells, rough):
    x, y, height, n = np.linspace(0, 1, W), np.zeros(W), 1.0, cells
    for _ in range(8):
        k, t = rng.random(n + 3) - .5, x * n
        i = t.astype(int)
        f = t - i
        if n < 24:
            f = f * f * (3 - 2 * f)
        y += height * (k[i] * (1 - f) + k[i + 1] * f)
        height, n = height * rough, 2 * n
    return y


yy = np.linspace(0, 1, H)[:, None]
top, low = np.array([92, 116, 146.]), np.array([196, 200, 200.])
img = top + (low - top) * np.clip(yy / .62, 0, 1)[..., None] ** 1.3
img = np.repeat(img, W, 1)
far, near = np.array([150, 166, 180.]), np.array([20, 34, 36.])
for j, (base, height, cells, rough) in enumerate([(.47, .20, 3, .52), (.55, .17, 4, .5), (.64, .15, 4, .5), (.74, .13, 5, .48), (.86, .12, 5, .5)]):
    line = base - height * ridge(cells, rough)
    t = (j / 4) ** .8
    colour = far + (near - far) * t
    d = yy - line[None, :]
    mask = np.clip(d * H, 0, 1)[..., None]
    mist = np.clip(d / .20, 0, 1)[..., None]            # paler towards the foot of each ridge
    lit = colour + (low * .78 - colour) * mist * (1 - t) * .55
    img = img * (1 - mask) + lit * mask
Image.fromarray(np.clip(img, 0, 255).astype('uint8')).save(sys.argv[1])
