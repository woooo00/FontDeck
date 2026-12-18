# -*- coding: utf-8 -*-
"""
FontDeck 宣传图本地合成。

用真实面板截图 + 本地排版拼 16:9 深色海报，界面部分不经过 AI 生成，
保证像素级与实际软件一致。两张图共用一套视觉规范：
  深空灰底 #14141b + 暗紫光晕 + 紫色 Logo + 白/紫标题 + 胶囊标签。

用法：
  python composite_promo.py <截图.png> <标题前段> <紫色强调段> <副文案|-> <标签(逗号分隔)|-> <输出.png>
"""
import sys
import os
from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 2560, 1440
BG = (20, 20, 27)
GLOW = (91, 91, 214)
PURPLE = (162, 140, 250)
WHITE = (245, 245, 250)
DIM = (170, 170, 185)

FONT_BOLD = r"C:\Windows\Fonts\msyhbd.ttc"
FONT_REG = r"C:\Windows\Fonts\msyh.ttc"

PROMO_DIR = r"C:\Users\6\WorkBuddy\2026-11-09-14-23-57\fontdeck\data\promo"


def font(size, bold=True):
    return ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size)


def rounded_mask(size, radius):
    m = Image.new("L", size, 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle([0, 0, size[0] - 1, size[1] - 1], radius=radius, fill=255)
    return m


def glow_layer():
    """暗紫色光晕：右上 + 左下两团，重度模糊。"""
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.ellipse([W - 900, -500, W + 700, 600], fill=GLOW + (70,))
    d.ellipse([-600, H - 600, 500, H + 500], fill=GLOW + (60,))
    d.ellipse([W * 0.45, H * 0.75, W * 0.85, H + 400], fill=GLOW + (35,))
    return layer.filter(ImageFilter.GaussianBlur(220))


def paste_shadow(base, box_xy, box_wh, radius, blur=40, alpha=160, offset=(0, 26)):
    """在 base 上画一张带投影的圆角底板用的阴影层。"""
    x, y = box_xy
    w, h = box_wh
    sh = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(sh)
    d.rounded_rectangle(
        [x - 30 + offset[0], y - 30 + offset[1], x + w + 30, y + h + 30],
        radius=radius + 28,
        fill=(0, 0, 0, alpha),
    )
    base.alpha_composite(sh.filter(ImageFilter.GaussianBlur(blur)))


def draw_logo(layer, x, y, size=104):
    """紫色圆角方形 + 白 F + 右侧 FontDeck 字样。返回结束 x。"""
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle([x, y, x + size, y + size], radius=int(size * 0.26), fill=(108, 92, 231, 255))
    f = font(int(size * 0.52))
    bb = d.textbbox((0, 0), "F", font=f)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    d.text((x + size / 2 - tw / 2 - bb[0], y + size / 2 - th / 2 - bb[1]), "F", font=f, fill=WHITE)
    ft = font(64)
    d.text((x + size + 34, y + size / 2 - 44), "FontDeck", font=ft, fill=WHITE)
    return x + size + 34 + 320


def draw_pill(layer, x, y, text):
    """描边胶囊标签，返回下一个 x。独立图层绘制，alpha 才能正确混合。"""
    f = font(48)
    pad_x, pad_y = 46, 30
    tmp = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
    bb = tmp.textbbox((0, 0), text, font=f)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    w, h = tw + pad_x * 2, th + pad_y * 2

    pill = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(pill)
    d.rounded_rectangle([0, 0, w - 1, h - 1], radius=h // 2, fill=(255, 255, 255, 36))
    d.rounded_rectangle([0, 0, w - 1, h - 1], radius=h // 2, outline=(255, 255, 255, 170), width=4)
    d.text((pad_x - bb[0], pad_y - bb[1]), text, font=f, fill=(255, 255, 255, 255))
    layer.alpha_composite(pill, (x, y))
    return x + w + 28


def draw_shot(base, shot, center_x, top_y, target_h):
    """真实截图：白底圆角卡片 + 投影，等比缩放到 target_h 高。"""
    ratio = target_h / shot.height
    tw = int(shot.width * ratio)
    im = shot.resize((tw, target_h), Image.LANCZOS).convert("RGBA")

    pad = 10
    card_w, card_h = tw + pad * 2, target_h + pad * 2
    x = int(center_x - card_w / 2)
    y = int(top_y)

    paste_shadow(base, (x, y), (card_w, card_h), radius=30, blur=60, alpha=190, offset=(0, 34))

    card = Image.new("RGBA", (card_w, card_h), (0, 0, 0, 0))
    d = ImageDraw.Draw(card)
    d.rounded_rectangle([0, 0, card_w - 1, card_h - 1], radius=30, fill=(250, 250, 252, 255))
    card.paste(im, (pad, pad), rounded_mask(im.size, 22))
    base.alpha_composite(card, (x, y))
    return x, y, card_w, card_h


def compose(shot_path, title_a, title_b, subtitle, tags, out_name):
    base = Image.new("RGBA", (W, H), BG + (255,))
    base.alpha_composite(glow_layer())
    layer = ImageDraw.Draw(base)

    # 左上 Logo
    draw_logo(base, 120, 110)

    # 主标题：两行，第二行整体紫色强调
    f_title = font(148)
    y = 400
    bb = layer.textbbox((0, 0), title_a, font=f_title)
    layer.text((130, y), title_a, font=f_title, fill=WHITE)
    y += (bb[3] - bb[1]) + 96
    layer.text((130, y), title_b, font=f_title, fill=PURPLE)
    y += (bb[3] - bb[1]) + 110

    # 副文案 / 标签
    if subtitle and subtitle != "-":
        layer.text((136, y + 6), subtitle, font=font(52, bold=False), fill=DIM)
        y += 130
    if tags and tags != "-":
        x = 130
        for t in tags.split(","):
            x = draw_pill(base, x, y, t.strip())

    # 右侧真实截图
    shot = Image.open(shot_path)
    target_h = 1150
    top_y = (H - target_h) // 2 - 10
    draw_shot(base, shot, W - 460, top_y, target_h)

    out = base.convert("RGB")
    path = os.path.join(PROMO_DIR, out_name)
    out.save(path, "PNG")
    print("saved:", path)


def compose_outline(out_name):
    """恢复转曲示意：描边字 → 实心字，本地绘制，无 AI 参与。"""
    base = Image.new("RGBA", (W, H), BG + (255,))
    base.alpha_composite(glow_layer())
    d = ImageDraw.Draw(base)

    draw_logo(base, 120, 110)

    # 标题
    f_title = font(140)
    d.text((130, 380), "转曲的文字，", font=f_title, fill=WHITE)
    d.text((130, 580), "也能找回来", font=f_title, fill=PURPLE)
    d.text((136, 800), "文字轮廓化之后，插件帮你认出它原来是什么字体",
           font=font(52, bold=False), fill=DIM)

    # 中央示意：左卡（描边字）→ 圆形箭头 → 右卡（实心字 + 识别结果）
    cy = 1120
    card_w, card_h = 700, 380
    gap = 120

    x1 = 210
    paste_shadow(base, (x1, cy - card_h // 2), (card_w, card_h), radius=36, blur=50, alpha=150)
    d.rounded_rectangle([x1, cy - card_h // 2, x1 + card_w, cy + card_h // 2],
                        radius=36, fill=(28, 28, 38, 255), outline=(70, 70, 90, 255), width=2)
    d.text((x1 + card_w / 2, cy), "示例文字", font=font(110),
           fill=BG, stroke_width=3, stroke_fill=(200, 200, 215, 255), anchor="mm")

    # 中间箭头圆
    cx = x1 + card_w + gap + 90
    arrow = Image.new("RGBA", (240, 240), (0, 0, 0, 0))
    da = ImageDraw.Draw(arrow)
    da.ellipse([20, 20, 220, 220], outline=(162, 140, 250, 230), width=10)
    da.line([(80, 120), (160, 120)], fill=(230, 225, 255, 255), width=12)
    da.line([(128, 88), (162, 120), (128, 152)], fill=(230, 225, 255, 255), width=12,
            joint="curve")
    base.alpha_composite(arrow.filter(ImageFilter.GaussianBlur(0.6)), (int(cx - 120), int(cy - 120)))

    # 右卡：紫色高亮，实心字
    x2 = cx + 210
    paste_shadow(base, (x2, cy - card_h // 2), (card_w, card_h), radius=36, blur=50, alpha=170)
    d.rounded_rectangle([x2, cy - card_h // 2, x2 + card_w, cy + card_h // 2],
                        radius=36, fill=(46, 39, 88, 255), outline=(150, 130, 240, 255), width=4)
    d.text((x2 + card_w / 2, cy - 56), "示例文字", font=font(110), fill=WHITE, anchor="mm")
    d.text((x2 + card_w / 2, cy + 92), "识别结果：方正舒体", font=font(44, bold=False),
           fill=PURPLE, anchor="mm")

    out = base.convert("RGB")
    path = os.path.join(PROMO_DIR, out_name)
    out.save(path, "PNG")
    print("saved:", path)


def compose_install(out_name):
    """一键安装示意：ttf 卡片 → 进度条，本地绘制。"""
    base = Image.new("RGBA", (W, H), BG + (255,))
    base.alpha_composite(glow_layer())
    d = ImageDraw.Draw(base)

    draw_logo(base, 120, 110)

    f_title = font(140)
    d.text((130, 360), "装字体，", font=f_title, fill=WHITE)
    d.text((780, 360), "不再是体力活", font=f_title, fill=PURPLE)
    d.text((136, 570), "双击字体文件丢进面板，进度条走完就能在 Illustrator 里用了",
           font=font(52, bold=False), fill=DIM)

    # 胶囊标签
    px = 136
    for t in ["一键安装", "字重展开", "系统字体也能卸载"]:
        px = draw_pill(base, px, 700, t)

    # 中央：ttf 文件卡片
    cy = 960
    card_w, card_h = 860, 280
    x1 = (W - card_w) // 2
    paste_shadow(base, (x1, cy - card_h // 2), (card_w, card_h), radius=36, blur=50, alpha=150)
    d.rounded_rectangle([x1, cy - card_h // 2, x1 + card_w, cy + card_h // 2],
                        radius=36, fill=(28, 28, 38, 255), outline=(70, 70, 90, 255), width=2)
    # 文件图标
    fx, fy = x1 + 90, cy - 52
    d.rounded_rectangle([fx, fy, fx + 74, fy + 96], radius=14,
                        fill=(46, 39, 88, 255), outline=(150, 130, 240, 255), width=3)
    d.text((fx + 37, fy + 48), "T", font=font(44), fill=PURPLE, anchor="mm")
    d.text((fx + 120, cy - 38), "Avenir Family.ttf", font=font(64), fill=WHITE)
    d.text((fx + 122, cy + 42), "拖入面板即可安装", font=font(40, bold=False), fill=DIM)

    # 向下箭头
    ax = W // 2
    d.line([(ax, cy + 180), (ax, cy + 330)], fill=(230, 225, 255, 255), width=14)
    d.line([(ax - 46, cy + 288), (ax, cy + 338), (ax + 46, cy + 288)],
           fill=(230, 225, 255, 255), width=14, joint="curve")

    # 底部进度条：已完成
    by = 1330
    bar_x0, bar_x1 = 260, W - 260
    bar_h = 56
    d.rounded_rectangle([bar_x0, by, bar_x1, by + bar_h], radius=bar_h // 2,
                        fill=(36, 36, 48, 255))
    fill_w = (bar_x1 - bar_x0) - 480
    d.rounded_rectangle([bar_x0, by, bar_x0 + fill_w, by + bar_h], radius=bar_h // 2,
                        fill=PURPLE + (255,))
    d.text((bar_x0 + fill_w + 40, by + bar_h // 2), "已安装 · 字重已展开",
           font=font(44), fill=WHITE, anchor="lm")

    out = base.convert("RGB")
    path = os.path.join(PROMO_DIR, out_name)
    out.save(path, "PNG")
    print("saved:", path)


if __name__ == "__main__":
    if sys.argv[1] == "outline":
        compose_outline(sys.argv[2])
    elif sys.argv[1] == "install":
        compose_install(sys.argv[2])
    else:
        shot, ta, tb, sub, tags, out = sys.argv[1:7]
        compose(shot, ta, tb, sub, tags, out)
