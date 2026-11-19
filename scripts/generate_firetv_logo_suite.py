"""
Master Fire TV Stick Logo & Asset Suite Generator for errorrTube
Produces all Amazon Fire TV and Android Leanback assets with ultra-high fidelity:
- 1280x720 Launcher Tile (Amazon Appstore Fire TV Spec)
- 1920x1080 Store Hero / Spotlight Background
- 512x512 & 114x114 Amazon Appstore Icons
- Leanback tv_banner.png across all Android TV densities (mdpi, hdpi, xhdpi, xxhdpi, xxxhdpi)
- In-App Transparent Horizontal Logo (logo_firetv_horizontal.png)
- App Mipmap Icons & Adaptive Foreground Icons
"""

import os
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import numpy as np

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONT_BOLD = r"C:\Windows\Fonts\segoeuib.ttf"
if not os.path.exists(FONT_BOLD):
    FONT_BOLD = r"C:\Windows\Fonts\arialbd.ttf"

def load_sources():
    # 1. Master Ribbon from ChatGPT image
    chatgpt_path = os.path.join(BASE_DIR, "ChatGPT Image Nov 13, 2026, 10_38_48 PM.png")
    im_chat = Image.open(chatgpt_path)
    crop = im_chat.crop((110, 100, 1130, 1140))
    arr = np.array(crop, dtype=np.float32)
    r = arr[:, :, 0]
    alpha = np.zeros_like(r)
    mask_solid = r > 45
    alpha[mask_solid] = 255
    mask_trans = (r >= 6) & (r <= 45)
    alpha[mask_trans] = (r[mask_trans] - 6.0) / (45.0 - 6.0) * 255.0
    out = np.dstack([arr[:, :, :3], alpha]).astype(np.uint8)
    ribbon_rgba = Image.fromarray(out, "RGBA")

    # 2. Master Wordmark from errorrTube Gradient Play Logo.png
    grad_path = os.path.join(BASE_DIR, "errorrTube Gradient Play Logo.png")
    im_grad = Image.open(grad_path)
    crop_wm = im_grad.crop((730, 190, 1960, 540))
    arr_wm = np.array(crop_wm, dtype=np.float32)
    max_c = np.max(arr_wm, axis=2)
    alpha_wm = np.clip((max_c - 12.0) / (255.0 - 12.0) * 255.0 * 1.05, 0, 255)
    alpha_wm[max_c < 18] = 0
    wm_out = np.dstack([arr_wm[:, :, :3], alpha_wm]).astype(np.uint8)
    wordmark_rgba = Image.fromarray(wm_out, "RGBA")

    return ribbon_rgba, wordmark_rgba

def create_firetv_tile_1280x720(ribbon_rgba, wordmark_rgba):
    W, H = 1280, 720
    # Scaled components
    target_ribbon_h = 240
    aspect = ribbon_rgba.width / ribbon_rgba.height
    target_ribbon_w = int(target_ribbon_h * aspect)
    ribbon_scaled = ribbon_rgba.resize((target_ribbon_w, target_ribbon_h), Image.Resampling.LANCZOS)

    target_wm_h = 160
    wm_aspect = wordmark_rgba.width / wordmark_rgba.height
    target_wm_w = int(target_wm_h * wm_aspect)
    wordmark_scaled = wordmark_rgba.resize((target_wm_w, target_wm_h), Image.Resampling.LANCZOS)

    divider_w = 3
    divider_h = 170
    divider = Image.new("RGBA", (divider_w, divider_h), (255, 255, 255, 42))

    # Badge: 'FIRE TV'
    badge_font = ImageFont.truetype(FONT_BOLD, 33)
    badge_text = "FIRE TV"
    draw_dummy = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    tb = draw_dummy.textbbox((0, 0), badge_text, font=badge_font)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    pad_x = 22
    pad_y = 10
    badge_w = tw + pad_x * 2
    badge_h = th + pad_y * 2

    spacing_ribbon_div = 32
    spacing_div_wm = 32
    spacing_wm_badge = 22

    total_w = target_ribbon_w + spacing_ribbon_div + divider_w + spacing_div_wm + target_wm_w + spacing_wm_badge + badge_w
    start_x = (W - total_w) // 2
    main_cy = 335

    ribbon_x = start_x
    ribbon_y = main_cy - target_ribbon_h // 2
    ribbon_cx = ribbon_x + target_ribbon_w // 2
    ribbon_cy = main_cy

    # 1. Dark radial gradient canvas
    y_coords, x_coords = np.ogrid[:H, :W]
    dist_canvas = np.sqrt((x_coords - W // 2) ** 2 + (y_coords - H // 2) ** 2)
    grad_t = np.clip(dist_canvas / 920.0, 0, 1)
    r_bg = (17 * (1 - grad_t) + 5 * grad_t).astype(np.uint8)
    g_bg = (20 * (1 - grad_t) + 6 * grad_t).astype(np.uint8)
    b_bg = (32 * (1 - grad_t) + 10 * grad_t).astype(np.uint8)
    bg_arr = np.dstack([r_bg, g_bg, b_bg, np.full((H, W), 255, dtype=np.uint8)])
    base = Image.fromarray(bg_arr, "RGBA")

    # 2. Ambient Red Backlight Glow behind ribbon
    dist_ribbon_sq = (x_coords - ribbon_cx) ** 2 + (y_coords - ribbon_cy) ** 2
    glow_mask = np.exp(-dist_ribbon_sq / (2 * (175.0 ** 2)))
    glow_arr = np.zeros((H, W, 4), dtype=np.uint8)
    glow_arr[:, :, 0] = (255 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 1] = (28 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 2] = (42 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 3] = (120 * glow_mask).astype(np.uint8)
    base = Image.alpha_composite(base, Image.fromarray(glow_arr, "RGBA"))

    # 3. Fire TV warm amber glow under badge
    dist_badge_sq = (x_coords - (start_x + total_w - 50)) ** 2 + (y_coords - ribbon_cy) ** 2
    amber_mask = np.exp(-dist_badge_sq / (2 * (135.0 ** 2)))
    amber_arr = np.zeros((H, W, 4), dtype=np.uint8)
    amber_arr[:, :, 0] = (255 * amber_mask).astype(np.uint8)
    amber_arr[:, :, 1] = (120 * amber_mask).astype(np.uint8)
    amber_arr[:, :, 2] = (12 * amber_mask).astype(np.uint8)
    amber_arr[:, :, 3] = (55 * amber_mask).astype(np.uint8)
    base = Image.alpha_composite(base, Image.fromarray(amber_arr, "RGBA"))

    # 4. Badge creation
    badge = Image.new("RGBA", (badge_w, badge_h), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(badge)
    bdraw.rounded_rectangle([0, 0, badge_w - 1, badge_h - 1], radius=badge_h // 2, fill=(35, 12, 18, 225))
    bdraw.rounded_rectangle([0, 0, badge_w - 1, badge_h - 1], radius=badge_h // 2, outline=(255, 120, 20, 235), width=2)
    bdraw.text((pad_x - tb[0], pad_y - tb[1] - 1), badge_text, fill=(255, 255, 255, 255), font=badge_font)

    # 5. Composite
    div_x = ribbon_x + target_ribbon_w + spacing_ribbon_div
    div_y = main_cy - divider_h // 2
    wm_x = div_x + divider_w + spacing_div_wm
    wm_y = main_cy - target_wm_h // 2
    badge_x = wm_x + target_wm_w + spacing_wm_badge
    badge_y = main_cy - badge_h // 2

    base.alpha_composite(ribbon_scaled, (ribbon_x, ribbon_y))
    base.alpha_composite(divider, (div_x, div_y))
    base.alpha_composite(wordmark_scaled, (wm_x, wm_y))
    base.alpha_composite(badge, (badge_x, badge_y))

    # 6. Subtitle
    draw_final = ImageDraw.Draw(base)
    sub_font = ImageFont.truetype(FONT_BOLD, 21)
    sub_text = "CINEMATIC STREAMING  •  4K ULTRA HD"
    stb = draw_final.textbbox((0, 0), sub_text, font=sub_font)
    stw, sth = stb[2] - stb[0], stb[3] - stb[1]
    sub_x = wm_x + (target_wm_w + spacing_wm_badge + badge_w - stw) // 2
    sub_y = wm_y + target_wm_h + 18
    draw_final.text((sub_x, sub_y), sub_text, fill=(160, 168, 182, 230), font=sub_font)

    # 7. Subtle inner TV tile frame
    draw_final.rounded_rectangle([2, 2, W - 3, H - 3], radius=16, outline=(255, 255, 255, 24), width=2)
    draw_final.line([(40, 3), (W - 40, 3)], fill=(255, 255, 255, 38), width=1)

    return base.convert("RGB")

def create_hero_1920x1080(ribbon_rgba, wordmark_rgba):
    W, H = 1920, 1080
    y_coords, x_coords = np.ogrid[:H, :W]
    cx, cy = 680, 520
    dist_sq = (x_coords - cx) ** 2 + (y_coords - cy) ** 2
    dist = np.sqrt(dist_sq)

    grad_t = np.clip(dist / 1400.0, 0, 1)
    r_bg = (18 * (1 - grad_t) + 5 * grad_t).astype(np.uint8)
    g_bg = (21 * (1 - grad_t) + 6 * grad_t).astype(np.uint8)
    b_bg = (34 * (1 - grad_t) + 9 * grad_t).astype(np.uint8)
    bg_arr = np.dstack([r_bg, g_bg, b_bg, np.full((H, W), 255, dtype=np.uint8)])
    base = Image.fromarray(bg_arr, "RGBA")

    # Ambient red glow
    glow_mask = np.exp(-dist_sq / (2 * (340.0 ** 2)))
    glow_arr = np.zeros((H, W, 4), dtype=np.uint8)
    glow_arr[:, :, 0] = (255 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 1] = (25 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 2] = (40 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 3] = (125 * glow_mask).astype(np.uint8)
    base = Image.alpha_composite(base, Image.fromarray(glow_arr, "RGBA"))

    # Amber glow
    dist_ember = np.sqrt((x_coords - 1420) ** 2 + (y_coords - 540) ** 2)
    ember_mask = np.exp(-(dist_ember ** 2) / (2 * (260.0 ** 2)))
    ember_arr = np.zeros((H, W, 4), dtype=np.uint8)
    ember_arr[:, :, 0] = (255 * ember_mask).astype(np.uint8)
    ember_arr[:, :, 1] = (110 * ember_mask).astype(np.uint8)
    ember_arr[:, :, 2] = (15 * ember_mask).astype(np.uint8)
    ember_arr[:, :, 3] = (50 * ember_mask).astype(np.uint8)
    base = Image.alpha_composite(base, Image.fromarray(ember_arr, "RGBA"))

    # Ribbon
    target_ribbon_h = 420
    aspect = ribbon_rgba.width / ribbon_rgba.height
    target_ribbon_w = int(target_ribbon_h * aspect)
    ribbon_scaled = ribbon_rgba.resize((target_ribbon_w, target_ribbon_h), Image.Resampling.LANCZOS)

    # Wordmark
    target_wm_h = 280
    wm_aspect = wordmark_rgba.width / wordmark_rgba.height
    target_wm_w = int(target_wm_h * wm_aspect)
    wordmark_scaled = wordmark_rgba.resize((target_wm_w, target_wm_h), Image.Resampling.LANCZOS)

    divider_w = 4
    divider_h = 300
    divider = Image.new("RGBA", (divider_w, divider_h), (255, 255, 255, 45))

    # Badge
    badge_font = ImageFont.truetype(FONT_BOLD, 52)
    badge_text = "FIRE TV"
    draw_dummy = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    tb = draw_dummy.textbbox((0, 0), badge_text, font=badge_font)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    pad_x = 32
    pad_y = 16
    bw = tw + pad_x * 2
    bh = th + pad_y * 2

    badge = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(badge)
    bdraw.rounded_rectangle([0, 0, bw - 1, bh - 1], radius=bh // 2, fill=(35, 12, 18, 230), outline=(255, 120, 20, 240), width=3)
    bdraw.text((pad_x - tb[0], pad_y - tb[1]), badge_text, fill=(255, 255, 255, 255), font=badge_font)

    spacing1 = 54
    spacing2 = 54
    spacing3 = 36

    total_w = target_ribbon_w + spacing1 + divider_w + spacing2 + target_wm_w + spacing3 + bw
    start_x = (W - total_w) // 2
    main_cy = 490

    ribbon_x = start_x
    ribbon_y = main_cy - target_ribbon_h // 2
    div_x = ribbon_x + target_ribbon_w + spacing1
    div_y = main_cy - divider_h // 2
    wm_x = div_x + divider_w + spacing2
    wm_y = main_cy - target_wm_h // 2
    badge_x = wm_x + target_wm_w + spacing3
    badge_y = main_cy - bh // 2

    base.alpha_composite(ribbon_scaled, (ribbon_x, ribbon_y))
    base.alpha_composite(divider, (div_x, div_y))
    base.alpha_composite(wordmark_scaled, (wm_x, wm_y))
    base.alpha_composite(badge, (badge_x, badge_y))

    draw_final = ImageDraw.Draw(base)
    sub_font = ImageFont.truetype(FONT_BOLD, 34)
    sub_text = "STREAM YOUR FAVORITE VIDEOS IN 4K ON AMAZON FIRE TV"
    stb = draw_final.textbbox((0, 0), sub_text, font=sub_font)
    stw, sth = stb[2] - stb[0], stb[3] - stb[1]
    sub_x = (W - stw) // 2
    sub_y = wm_y + target_wm_h + 40
    draw_final.text((sub_x, sub_y), sub_text, fill=(160, 170, 185, 230), font=sub_font)

    return base.convert("RGB")

def create_square_icon(ribbon_rgba, size=512):
    S = size
    y, x = np.ogrid[:S, :S]
    cx, cy = S // 2, S // 2
    dist = np.sqrt((x - cx) ** 2 + (y - cy) ** 2)
    grad_t = np.clip(dist / (S * 0.72), 0, 1)

    r_bg = (18 * (1 - grad_t) + 6 * grad_t).astype(np.uint8)
    g_bg = (21 * (1 - grad_t) + 7 * grad_t).astype(np.uint8)
    b_bg = (33 * (1 - grad_t) + 11 * grad_t).astype(np.uint8)
    bg_arr = np.dstack([r_bg, g_bg, b_bg, np.full((S, S), 255, dtype=np.uint8)])
    base = Image.fromarray(bg_arr, "RGBA")

    # Ambient glow
    glow_mask = np.exp(-(dist ** 2) / (2 * ((S * 0.22) ** 2)))
    glow_arr = np.zeros((S, S, 4), dtype=np.uint8)
    glow_arr[:, :, 0] = (255 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 1] = (30 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 2] = (45 * glow_mask).astype(np.uint8)
    glow_arr[:, :, 3] = (120 * glow_mask).astype(np.uint8)
    base = Image.alpha_composite(base, Image.fromarray(glow_arr, "RGBA"))

    # Ribbon mark
    target_h = int(S * 0.57)
    aspect = ribbon_rgba.width / ribbon_rgba.height
    target_w = int(target_h * aspect)
    ribbon_scaled = ribbon_rgba.resize((target_w, target_h), Image.Resampling.LANCZOS)
    rx = (S - target_w) // 2
    ry = (S - target_h) // 2 - int(S * 0.04)
    base.alpha_composite(ribbon_scaled, (rx, ry))

    # Badge
    fsize = max(11, int(S * 0.055))
    badge_font = ImageFont.truetype(FONT_BOLD, fsize)
    badge_text = "FIRE TV"
    draw_dummy = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    tb = draw_dummy.textbbox((0, 0), badge_text, font=badge_font)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    pad_x = max(6, int(S * 0.043))
    pad_y = max(3, int(S * 0.018))
    bw = tw + pad_x * 2
    bh = th + pad_y * 2

    badge = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(badge)
    border_w = max(1, int(S * 0.004))
    bdraw.rounded_rectangle([0, 0, bw - 1, bh - 1], radius=bh // 2, fill=(38, 12, 18, 230), outline=(255, 115, 20, 240), width=border_w)
    bdraw.text((pad_x - tb[0], pad_y - tb[1]), badge_text, fill=(255, 255, 255, 255), font=badge_font)

    bx = (S - bw) // 2
    by = S - bh - int(S * 0.075)
    base.alpha_composite(badge, (bx, by))

    draw_final = ImageDraw.Draw(base)
    corner_r = max(4, int(S * 0.035))
    draw_final.rounded_rectangle([2, 2, S - 3, S - 3], radius=corner_r, outline=(255, 255, 255, 25), width=border_w)

    return base.convert("RGB")

def create_adaptive_foreground(ribbon_rgba, size):
    S = size
    canvas = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    cx, cy = S // 2, S // 2

    # Ribbon
    target_h = int(S * 0.48)
    aspect = ribbon_rgba.width / ribbon_rgba.height
    target_w = int(target_h * aspect)
    ribbon_scaled = ribbon_rgba.resize((target_w, target_h), Image.Resampling.LANCZOS)
    rx = (S - target_w) // 2
    ry = (S - target_h) // 2 - int(S * 0.03)
    canvas.alpha_composite(ribbon_scaled, (rx, ry))

    # Badge
    fsize = max(9, int(S * 0.048))
    badge_font = ImageFont.truetype(FONT_BOLD, fsize)
    badge_text = "FIRE TV"
    dd = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    tb = dd.textbbox((0, 0), badge_text, font=badge_font)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    px = max(4, int(S * 0.032))
    py = max(2, int(S * 0.014))
    bw, bh = tw + px * 2, th + py * 2

    badge = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(badge)
    border_w = max(1, int(S * 0.003))
    bdraw.rounded_rectangle([0, 0, bw - 1, bh - 1], radius=bh // 2, fill=(38, 12, 18, 235), outline=(255, 115, 20, 245), width=border_w)
    bdraw.text((px - tb[0], py - tb[1]), badge_text, fill=(255, 255, 255, 255), font=badge_font)

    bx = (S - bw) // 2
    by = ry + target_h + int(S * 0.02)
    canvas.alpha_composite(badge, (bx, by))

    return canvas

def create_horizontal_transparent_logo(ribbon_rgba, wordmark_rgba):
    target_ribbon_h = 160
    aspect = ribbon_rgba.width / ribbon_rgba.height
    target_ribbon_w = int(target_ribbon_h * aspect)
    ribbon_scaled = ribbon_rgba.resize((target_ribbon_w, target_ribbon_h), Image.Resampling.LANCZOS)

    target_wm_h = 110
    wm_aspect = wordmark_rgba.width / wordmark_rgba.height
    target_wm_w = int(target_wm_h * wm_aspect)
    wordmark_scaled = wordmark_rgba.resize((target_wm_w, target_wm_h), Image.Resampling.LANCZOS)

    divider_w = 2
    divider_h = 115
    divider = Image.new("RGBA", (divider_w, divider_h), (255, 255, 255, 60))

    badge_font = ImageFont.truetype(FONT_BOLD, 26)
    badge_text = "FIRE TV"
    draw_dummy = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    tb = draw_dummy.textbbox((0, 0), badge_text, font=badge_font)
    tw, th = tb[2] - tb[0], tb[3] - tb[1]
    pad_x = 16
    pad_y = 7
    bw = tw + pad_x * 2
    bh = th + pad_y * 2

    badge = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(badge)
    bdraw.rounded_rectangle([0, 0, bw - 1, bh - 1], radius=bh // 2, fill=(38, 12, 18, 230), outline=(255, 115, 20, 240), width=2)
    bdraw.text((pad_x - tb[0], pad_y - tb[1]), badge_text, fill=(255, 255, 255, 255), font=badge_font)

    spacing1 = 20
    spacing2 = 20
    spacing3 = 16

    total_w = target_ribbon_w + spacing1 + divider_w + spacing2 + target_wm_w + spacing3 + bw
    total_h = max(target_ribbon_h, target_wm_h, bh) + 20

    canvas = Image.new("RGBA", (total_w, total_h), (0, 0, 0, 0))
    cy = total_h // 2

    # Subtle ambient glow behind ribbon
    glow_canvas = Image.new("RGBA", (total_w, total_h), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(glow_canvas)
    rx = target_ribbon_w // 2
    gdraw.ellipse([rx - 90, cy - 90, rx + 90, cy + 90], fill=(230, 30, 40, 75))
    glow_canvas = glow_canvas.filter(ImageFilter.GaussianBlur(35))
    canvas.alpha_composite(glow_canvas)

    canvas.alpha_composite(ribbon_scaled, (0, cy - target_ribbon_h // 2))
    canvas.alpha_composite(divider, (target_ribbon_w + spacing1, cy - divider_h // 2))
    wm_x = target_ribbon_w + spacing1 + divider_w + spacing2
    canvas.alpha_composite(wordmark_scaled, (wm_x, cy - target_wm_h // 2))
    canvas.alpha_composite(badge, (wm_x + target_wm_w + spacing3, cy - bh // 2))

    return canvas

def main():
    print("Loading source logos...")
    ribbon_rgba, wordmark_rgba = load_sources()

    # 1. Generate 1280x720 Launcher Tile
    print("Generating 1280x720 Fire TV Launcher Tile...")
    tile_1280 = create_firetv_tile_1280x720(ribbon_rgba, wordmark_rgba)

    # 2. Generate 1920x1080 Hero Background
    print("Generating 1920x1080 Fire TV Hero Background...")
    hero_1080 = create_hero_1920x1080(ribbon_rgba, wordmark_rgba)

    # 3. Generate Square Icons (512x512, 114x114)
    print("Generating Amazon Appstore Icons (512x512, 114x114)...")
    icon_512 = create_square_icon(ribbon_rgba, 512)
    icon_114 = create_square_icon(ribbon_rgba, 114)

    # 4. Generate Transparent Horizontal Logo
    print("Generating transparent horizontal in-app logo...")
    horiz_logo = create_horizontal_transparent_logo(ribbon_rgba, wordmark_rgba)

    # Save to store_assets
    store_dir = os.path.join(BASE_DIR, "fire-tv-app", "store_assets")
    os.makedirs(store_dir, exist_ok=True)
    tile_1280.save(os.path.join(store_dir, "firetv_launcher_1280x720.png"), "PNG")
    hero_1080.save(os.path.join(store_dir, "firetv_hero_background_1920x1080.png"), "PNG")
    icon_512.save(os.path.join(store_dir, "icon_512x512.png"), "PNG")
    icon_114.save(os.path.join(store_dir, "icon_114x114.png"), "PNG")
    tile_1280.resize((320, 180), Image.Resampling.LANCZOS).save(os.path.join(store_dir, "banner_320x180.png"), "PNG")
    horiz_logo.save(os.path.join(store_dir, "logo_firetv_horizontal.png"), "PNG")

    # Also save to fire-tv-app/app/src/main/res/drawable
    res_dir = os.path.join(BASE_DIR, "fire-tv-app", "app", "src", "main", "res")

    # Leanback banner sizes
    banners = {
        os.path.join(res_dir, "drawable", "tv_banner.png"): (1280, 720),
        os.path.join(res_dir, "drawable-hdpi", "tv_banner.png"): (240, 135),
        os.path.join(res_dir, "drawable-xhdpi", "tv_banner.png"): (320, 180),
        os.path.join(res_dir, "drawable-xxhdpi", "tv_banner.png"): (480, 270),
        os.path.join(res_dir, "drawable-xxxhdpi", "tv_banner.png"): (640, 360),
    }

    for path, (bw, bh) in banners.items():
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tile_1280.resize((bw, bh), Image.Resampling.LANCZOS).save(path, "PNG")

    # In-app horizontal logo
    horiz_scales = {
        os.path.join(res_dir, "drawable", "logo_firetv_horizontal.png"): horiz_logo.size,
        os.path.join(res_dir, "drawable-hdpi", "logo_firetv_horizontal.png"): (int(horiz_logo.width * 0.5), int(horiz_logo.height * 0.5)),
        os.path.join(res_dir, "drawable-xhdpi", "logo_firetv_horizontal.png"): (int(horiz_logo.width * 0.67), int(horiz_logo.height * 0.67)),
        os.path.join(res_dir, "drawable-xxhdpi", "logo_firetv_horizontal.png"): (int(horiz_logo.width * 0.85), int(horiz_logo.height * 0.85)),
        os.path.join(res_dir, "drawable-xxxhdpi", "logo_firetv_horizontal.png"): horiz_logo.size,
    }

    for path, (hw, hh) in horiz_scales.items():
        os.makedirs(os.path.dirname(path), exist_ok=True)
        horiz_logo.resize((hw, hh), Image.Resampling.LANCZOS).save(path, "PNG")

    # Mipmap icons: update ic_launcher, ic_launcher_round, and ic_launcher_foreground
    mipmap_sizes = {
        "mipmap-mdpi": (48, 108),
        "mipmap-hdpi": (72, 162),
        "mipmap-xhdpi": (96, 216),
        "mipmap-xxhdpi": (144, 324),
        "mipmap-xxxhdpi": (192, 432),
    }

    for folder, (msize, fgsize) in mipmap_sizes.items():
        mdir = os.path.join(res_dir, folder)
        os.makedirs(mdir, exist_ok=True)
        m_img = create_square_icon(ribbon_rgba, msize)
        m_img.save(os.path.join(mdir, "ic_launcher.png"), "PNG")
        m_img.save(os.path.join(mdir, "ic_launcher_round.png"), "PNG")

        fg_img = create_adaptive_foreground(ribbon_rgba, fgsize)
        fg_img.save(os.path.join(mdir, "ic_launcher_foreground.png"), "PNG")

    print("All Fire TV assets (including adaptive foregrounds) successfully generated and deployed!")

if __name__ == "__main__":
    main()
