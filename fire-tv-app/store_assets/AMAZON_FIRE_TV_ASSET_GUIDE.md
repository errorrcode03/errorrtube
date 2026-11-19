# Amazon Fire TV Stick Asset & Logo Specification Guide

This directory contains the production-grade branding and logo assets specifically tailored for **Amazon Fire TV Stick** and **Android TV Leanback** environments for **errorrTube**.

---

## 1. Amazon Appstore & Fire TV Launcher Specifications

| Asset Name | Resolution | Aspect Ratio | Format / Color Depth | Usage / Amazon Requirement |
| :--- | :--- | :--- | :--- | :--- |
| **`firetv_launcher_1280x720.png`** | **1280 × 720 px** | 16:9 | 24-bit PNG, **Opaque** | **Main Fire TV Launcher Row & Store Tile**. Displayed on the Fire TV Stick home screen, Recent Apps row, and Appstore cards. |
| **`firetv_hero_background_1920x1080.png`** | **1920 × 1080 px** | 16:9 | 24-bit PNG, **Opaque** | **Fire TV Detail Page & Spotlight Background**. Rendered behind the UI when a user highlights or browses errorrTube. |
| **`icon_512x512.png`** | **512 × 512 px** | 1:1 | Opaque PNG | **Amazon Appstore Large Icon**. Derived from the existing square app icon. |
| **`icon_114x114.png`** | **114 × 114 px** | 1:1 | Opaque PNG | **Amazon Appstore Small Icon**. Derived from the existing square app icon. |
| **`banner_320x180.png`** | **320 × 180 px** | 16:9 | 24-bit PNG | **Standard Android Leanback Banner**. Base density fallback for Android TV / Fire TV side-loaded launchers. |
| **`logo_firetv_16x9_1280x720.png`** | **1280 × 720 px** | 16:9 | 24-bit PNG, Opaque | 16:9 store artwork derived from the supplied image. The APK setup and splash screens use `res/drawable/logo_firetv_16x9.png`. |
| **`logo_firetv_horizontal.png`** | **726 × 180 px** | Variable | 32-bit PNG, **Transparent** | Transparent wordmark artwork for layouts that need a compact logo on a separate background. |

---

## 2. Design Philosophy & Fire TV Stick Adaptations

1. **Original artwork**:
   - The supplied `errorrTube_amazon_fire_tv.png` is the 3840 × 2160 source for the 16:9 Fire TV home banner and store artwork.
   - The source artwork is resized proportionally without redesign or cropping.
   - The existing app startup logo and square launcher icon are preserved unchanged.

2. **TV display**:
   - 16:9 copies are provided for the Fire TV home row, detail artwork, and TV banner resources.
   - The store square icon is derived from the existing launcher icon, not from the 16:9 banner.

---

## 3. In-App Integration Summary

The Fire TV APK (`dist/errorrtube-firetv.apk`) has been updated with:
- **`tv_banner.png`** deployed across all screen densities:
  - `res/drawable/tv_banner.png` (1280 × 720)
  - `res/drawable-xhdpi/tv_banner.png` (320 × 180)
  - `res/drawable-hdpi/tv_banner.png` (240 × 135)
  - `res/drawable-xxhdpi/tv_banner.png` (480 × 270)
  - `res/drawable-xxxhdpi/tv_banner.png` (640 × 360)
- **`logo_firetv_16x9.png`** and the splash screen keep the existing startup artwork.
- **Application icons** in `mipmap-*` keep the existing square launcher design.

---

## 4. Re-generating Assets

The editable 16:9 artwork master is `errorrtube_firetv_banner_source.png` in
this directory. The square store icon is resized from the existing
`mipmap-xxxhdpi/ic_launcher.png`. To rebuild the banner PNG sizes used by the
APK and store artwork:
```powershell
.\scripts\apply_firetv_logo_assets.ps1
```
To recompile the Fire TV APK:
```powershell
$env:JAVA_HOME="C:\Program Files\Java\jdk-18.0.1.1"
cd fire-tv-app
.\gradlew.bat assembleRelease
```
