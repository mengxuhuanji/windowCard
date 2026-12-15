"""Generate the tray / shortcut icon.

Usage:  python scripts/make-assets.py
Outputs: assets/tray.ico
"""
from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
ASSETS.mkdir(exist_ok=True)


# --------------------------------------------------------------------------- #
# Tray icon (multi-size .ico)
# --------------------------------------------------------------------------- #
def make_tray_icon() -> None:
    S = 512
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # rounded square background with vertical gradient
    bg = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    grad = Image.new("RGBA", (S, S))
    gd = ImageDraw.Draw(grad)
    top, bottom = (44, 30, 86), (13, 11, 35)
    for y in range(S):
        t = y / (S - 1)
        c = tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)) + (255,)
        gd.line([(0, y), (S, y)], fill=c)
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle([40, 40, S - 40, S - 40], radius=112, fill=255)
    bg.paste(grad, (0, 0), mask)

    # soft gold glow in the middle
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([116, 116, S - 116, S - 116], fill=(255, 196, 120, 90))
    glow = glow.filter(ImageFilter.GaussianBlur(46))
    glow.putalpha(Image.composite(glow.getchannel("A"), Image.new("L", (S, S), 0), mask))
    img = Image.alpha_composite(img, bg)
    img = Image.alpha_composite(img, glow)
    d = ImageDraw.Draw(img)

    # gold border
    d.rounded_rectangle([40, 40, S - 40, S - 40], radius=112, outline=(243, 210, 154, 210), width=10)

    # four-point star
    cx = cy = S / 2

    def star(r_out: float, r_in: float, n: int = 4, rot: float = 0.0) -> list[tuple[float, float]]:
        pts = []
        for i in range(n * 2):
            ang = rot + i * math.pi / n
            r = r_out if i % 2 == 0 else r_in
            pts.append((cx + r * math.cos(ang), cy + r * math.sin(ang)))
        return pts

    d.polygon(star(168, 40), fill=(246, 216, 162, 255))
    d.polygon(star(168, 40, rot=math.radians(45)), fill=(246, 216, 162, 255))
    d.ellipse([cx - 30, cy - 30, cx + 30, cy + 30], fill=(38, 26, 78, 255))
    d.ellipse([cx - 15, cy - 15, cx + 15, cy + 15], fill=(255, 232, 190, 255))

    sizes = [(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)]
    out = ASSETS / "tray.ico"
    img.save(out, format="ICO", sizes=sizes)
    print(f"wrote {out} ({out.stat().st_size} bytes)")


if __name__ == "__main__":
    make_tray_icon()
