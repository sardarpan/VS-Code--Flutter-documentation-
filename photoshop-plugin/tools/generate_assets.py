"""Generate the small PNG assets referenced by manifest.json and index.html.
Run with: python3 tools/generate_assets.py
Only Python's standard library is required.
"""
from pathlib import Path
import math
import struct
import zlib

ROOT = Path(__file__).resolve().parents[1]


def save_png(path, width, height, pixels):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xffffffff)
    raw = b"".join(b"\x00" + bytes(channel for pixel in row for channel in pixel) for row in pixels)
    content = b"\x89PNG\r\n\x1a\n"
    content += chunk(b"IHDR", struct.pack(">2I5B", width, height, 8, 6, 0, 0, 0))
    content += chunk(b"IDAT", zlib.compress(raw, 9))
    content += chunk(b"IEND", b"")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


def make_icon(size):
    pix = [[(0, 0, 0, 0) for _ in range(size)] for _ in range(size)]
    scale = size / 48
    def put(x, y, color):
        if 0 <= x < size and 0 <= y < size:
            pix[y][x] = color
    def circle(cx, cy, r, color):
        cx, cy, r = cx*scale, cy*scale, r*scale
        for y in range(max(0, int(cy-r-1)), min(size, int(cy+r+2))):
            for x in range(max(0, int(cx-r-1)), min(size, int(cx+r+2))):
                if (x-cx)**2 + (y-cy)**2 <= r*r:
                    put(x, y, color)
    def line(x1, y1, x2, y2, color, thickness=1.5):
        x1,y1,x2,y2=[v*scale for v in (x1,y1,x2,y2)]
        steps=max(1,int(math.hypot(x2-x1,y2-y1)*2))
        for i in range(steps+1):
            t=i/steps
            circle((x1+(x2-x1)*t)/scale,(y1+(y2-y1)*t)/scale,thickness*scale/2,color)
    # Warm rose badge, album-spread outline, and a small floral mark.
    circle(24,24,22,(153,119,118,255))
    circle(24,24,19,(84,67,72,255))
    white=(250,245,238,255); gold=(224,190,155,255)
    line(12,14,23,14,white,1.7); line(12,14,12,33,white,1.7)
    line(12,33,23,33,white,1.7); line(23,14,23,33,white,1.7)
    line(24,15,35,15,gold,1.7); line(35,15,35,33,gold,1.7)
    line(24,33,35,33,gold,1.7); line(24,15,24,33,gold,1.7)
    line(23.5,16,23.5,32,white,1)
    circle(30,23,2.1,gold); circle(30,23,0.8,white)
    return pix


def brush_alpha(x, y, seed, torn=False):
    # Smooth deterministic edge wobble, larger on painterly masks.
    wobble = (math.sin(x*13.0 + seed)*0.025 + math.sin(y*17.0 + seed*2)*0.021
              + math.sin((x+y)*29 + seed)*0.012)
    if torn:
        # Landscape strip with a paper-like, irregular silhouette.
        vertical = abs(y - 0.5) / (0.34 + wobble)
        horizontal = abs(x - 0.5) / (0.47 + 0.014*math.sin(y*70+seed))
        edge = max(vertical, horizontal)
    else:
        # A cloud of overlapping daubs, each with its own broken edge.
        centers = [(.25,.48,.25,.31),(.43,.39,.29,.34),(.64,.48,.28,.32),(.78,.54,.17,.24),(.48,.62,.31,.22)]
        edge = 2.0
        for k,(cx,cy,rx,ry) in enumerate(centers):
            dx=(x-cx)/(rx + 0.025*math.sin(y*47+seed+k))
            dy=(y-cy)/(ry + 0.025*math.sin(x*51+seed-k))
            edge=min(edge, math.sqrt(dx*dx+dy*dy))
        # Small splashes for organic brush texture.
        if seed % 3 == 0:
            for cx,cy,r in [(.13,.26,.07),(.83,.73,.08),(.33,.82,.055),(.72,.2,.05)]:
                edge=min(edge,math.hypot(x-cx,y-cy)/(r + .01*math.sin(x*90+seed)))
    # Convert the edge distance into a slightly feathered antialiased alpha.
    coverage=max(0.0,min(1.0,(1.035-edge)*34))
    return int(coverage*255)


def make_mask(seed, torn=False):
    size=512
    rows=[]
    for py in range(size):
        y=py/(size-1)
        row=[]
        for px in range(size):
            x=px/(size-1)
            a=brush_alpha(x,y,seed,torn)
            row.append((255,255,255,a))
        rows.append(row)
    return rows


def main():
    save_png(ROOT/"icons/icon_48.png",48,48,make_icon(48))
    save_png(ROOT/"icons/icon_dark_23.png",23,23,make_icon(23))
    save_png(ROOT/"icons/icon_light_23.png",23,23,make_icon(23))
    masks=ROOT/"masks"
    for i in range(1,8):
        save_png(masks/f"mask_{i}.png",512,512,make_mask(i))
    for i in range(1,6):
        save_png(masks/f"torn_{i}.png",512,512,make_mask(i+20,True))
    print("Generated 3 plugin icons and 12 transparent mask PNGs.")

if __name__ == "__main__":
    main()
