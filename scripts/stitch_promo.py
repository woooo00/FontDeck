# -*- coding: utf-8 -*-
"""把 5 张宣传图竖向拼成一张长图，接缝处交叉渐变融合。"""
import os
from PIL import Image

PROMO_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "promo")

FILES = ["kv-16x9.png", "feat-overview.png", "feat-update.png",
         "feat-outline-recovery.png", "feat-install.png"]
OUT = os.path.join(PROMO_DIR, "long-promo.png")
TARGET_W = 2560
OVERLAP = 220  # 相邻两张的重叠渐变高度


def gradient_mask(w, h):
    """垂直渐变：顶部 0 → 底部 255。"""
    g = Image.linear_gradient("L").resize((w, h))
    return g


def cover_watermark(im):
    """用带羽化边缘的深色块盖掉右下角生成平台水印。"""
    import numpy as np
    w, h = im.size
    x0, y0 = int(w * 0.68), int(h * 0.85)
    pw, ph = w - x0, h - y0
    feather = 80
    xs = np.arange(pw).reshape(1, pw)
    ys = np.arange(ph).reshape(ph, 1)
    mask = np.minimum(255, np.minimum(xs * 255 // feather, ys * 255 // feather))
    patch = Image.new("RGB", (pw, ph), (20, 20, 27))
    im.paste(patch, (x0, y0), Image.fromarray(mask.astype("uint8")))
    return im


def main():
    imgs = []
    for name in FILES:
        p = os.path.join(PROMO_DIR, name)
        im = Image.open(p).convert("RGB")
        if im.width != TARGET_W:
            h = round(im.height * TARGET_W / im.width)
            im = im.resize((TARGET_W, h), Image.LANCZOS)
        if name == FILES[0]:
            im = cover_watermark(im)
        imgs.append(im)
        print("loaded:", name, im.size)

    total_h = sum(im.height for im in imgs) - OVERLAP * (len(imgs) - 1)
    canvas = imgs[0]
    for nxt in imgs[1:]:
        ch, nh = canvas.height, nxt.height
        new_h = ch + nh - OVERLAP
        out = Image.new("RGB", (canvas.width, new_h))
        out.paste(canvas, (0, 0))

        # 接缝区：canvas 底部 overlap 与 nxt 顶部 overlap 交叉渐变
        grad = gradient_mask(canvas.width, OVERLAP)
        bottom = canvas.crop((0, ch - OVERLAP, canvas.width, ch))
        top = nxt.crop((0, 0, canvas.width, OVERLAP))
        out.paste(Image.composite(top, bottom, grad), (0, ch - OVERLAP))
        # 新图剩余部分
        out.paste(nxt.crop((0, OVERLAP, canvas.width, nh)), (0, ch))
        canvas = out
        print("appended:", nxt.size[1], "-> total", canvas.height)

    canvas.save(OUT, "PNG")
    print("saved:", OUT, canvas.size)


if __name__ == "__main__":
    main()
