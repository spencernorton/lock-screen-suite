# Demonstration

The real GNOME lock dialog in an isolated session, with a computed wallpaper and
a made-up weather reading. The wallpaper has not been prepared for the weather.

- [GIF](lock-screen.gif) · [reduced-motion still](lock-screen-still.png)
- Source: the code of version 3.0.0; the wallpaper is computed by [`wallpaper.py`](wallpaper.py)
- Runtime: GNOME Shell 50.1 on Ubuntu 26.04, using an isolated home and session bus, without a network.
- 20 frames at 12 per second; 2,912,150 bytes.
- GIF SHA-256: `872947af26226458ef20db7474c2ef1dce019a2fbb9e532e54801667d4ed499d`

Frames are captures of the real interface. The weather was moved on by a twelfth
of a second for each one, so the rain falls at its real speed. The still and GIF
contain only rendered pixels, without text metadata.
