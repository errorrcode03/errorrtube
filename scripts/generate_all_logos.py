import os
from PIL import Image, ImageDraw

SOURCE_PATH = 'ChatGPT Image Nov 13, 2026, 10_38_48 PM.png'

def create_circular_mask(size):
    mask = Image.new('L', (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.ellipse((0, 0, size, size), fill=255)
    return mask

def create_rounded_mask(size, radius_ratio=0.18):
    mask = Image.new('L', (size, size), 0)
    draw = ImageDraw.Draw(mask)
    r = int(size * radius_ratio)
    draw.rounded_rectangle((0, 0, size, size), radius=r, fill=255)
    return mask

def main():
    if not os.path.exists(SOURCE_PATH):
        raise FileNotFoundError(f"Source image not found: {SOURCE_PATH}")
    
    src = Image.open(SOURCE_PATH).convert('RGBA')
    w, h = src.size
    print(f"Loaded source logo: {w}x{h}, mode: {src.mode}")

    # 1. Generate Web Application icons
    web_targets = [
        ('client/src/assets/logo.png', 512),
        ('client/public/logo.png', 512),
        ('client/public/icon-512.png', 512),
        ('client/public/icon-192.png', 192),
        ('client/public/icon-32.png', 32),
        ('client/public/icon-16.png', 16),
        ('android-app/app/src/main/res/drawable-nodpi/logo_wordmark.png', 512)
    ]

    for path, size in web_targets:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        resized = src.resize((size, size), Image.Resampling.LANCZOS)
        resized.save(path, 'PNG', optimize=True)
        print(f"Saved {path} ({size}x{size})")

    # Generate multi-size favicon.ico
    ico_sizes = [(16, 16), (32, 32), (48, 48), (64, 64)]
    ico_images = [src.resize(s, Image.Resampling.LANCZOS) for s in ico_sizes]
    ico_path = 'client/public/favicon.ico'
    ico_images[0].save(ico_path, format='ICO', sizes=ico_sizes, append_images=ico_images[1:])
    print(f"Saved {ico_path} (multi-size ICO)")

    # 2. Android Mipmap densities
    # Standard sizes: mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192
    launcher_densities = {
        'mdpi': 48,
        'hdpi': 72,
        'xhdpi': 96,
        'xxhdpi': 144,
        'xxxhdpi': 192
    }

    # Foreground adaptive icon sizes (108dp canvas):
    # mdpi: 108, hdpi: 162, xhdpi: 216, xxhdpi: 324, xxxhdpi: 432
    foreground_densities = {
        'mdpi': 108,
        'hdpi': 162,
        'xhdpi': 216,
        'xxhdpi': 324,
        'xxxhdpi': 432
    }

    base_res = 'android-app/app/src/main/res'

    for density, size in launcher_densities.items():
        density_dir = os.path.join(base_res, f'mipmap-{density}')
        os.makedirs(density_dir, exist_ok=True)

        # Standard launcher icon (squircle / rounded rectangle with subtle curve)
        launcher_img = src.resize((size, size), Image.Resampling.LANCZOS)
        mask_rounded = create_rounded_mask(size, radius_ratio=0.18)
        launcher_masked = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        launcher_masked.paste(launcher_img, (0, 0), mask_rounded)
        launcher_path = os.path.join(density_dir, 'ic_launcher.png')
        launcher_masked.save(launcher_path, 'PNG', optimize=True)

        # Round launcher icon (circular)
        mask_circle = create_circular_mask(size)
        round_masked = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        round_masked.paste(launcher_img, (0, 0), mask_circle)
        round_path = os.path.join(density_dir, 'ic_launcher_round.png')
        round_masked.save(round_path, 'PNG', optimize=True)

        print(f"Generated Android {density}: ic_launcher.png & ic_launcher_round.png ({size}x{size})")

    for density, fg_size in foreground_densities.items():
        density_dir = os.path.join(base_res, f'mipmap-{density}')
        os.makedirs(density_dir, exist_ok=True)

        # Adaptive icon foreground
        # In Android adaptive icons, canvas is 108dp and safe area is center 72dp (66.67%).
        # In our source logo, the icon width is ~57% of canvas, perfectly fitting the 66% safe area!
        # Scaling the whole 1254x1254 image to fg_size preserves the glow and position exactly.
        fg_img = src.resize((fg_size, fg_size), Image.Resampling.LANCZOS)
        fg_path = os.path.join(density_dir, 'ic_launcher_foreground.png')
        fg_img.save(fg_path, 'PNG', optimize=True)
        print(f"Generated Android {density}: ic_launcher_foreground.png ({fg_size}x{fg_size})")

    print("\nAll logo and icon assets successfully generated!")

if __name__ == '__main__':
    main()
