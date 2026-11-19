$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$repoRoot = Split-Path -Parent $PSScriptRoot
$assetsDir = Join-Path $repoRoot 'fire-tv-app/store_assets'
$bannerPath = Join-Path $assetsDir 'errorrtube_firetv_banner_source.png'
$launcherIconPath = Join-Path $repoRoot 'fire-tv-app/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png'

if (!(Test-Path -LiteralPath $bannerPath) -or !(Test-Path -LiteralPath $launcherIconPath)) {
    throw "Expected the original 16:9 logo and launcher icon in the Fire TV assets."
}

function Write-ResizedPng {
    param(
        [Parameter(Mandatory = $true)][System.Drawing.Image]$Source,
        [Parameter(Mandatory = $true)][string]$Destination,
        [Parameter(Mandatory = $true)][int]$Width,
        [Parameter(Mandatory = $true)][int]$Height
    )

    $bitmap = [System.Drawing.Bitmap]::new(
        $Width,
        $Height,
        [System.Drawing.Imaging.PixelFormat]::Format24bppRgb
    )
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $graphics.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
        $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $graphics.DrawImage(
            $Source,
            [System.Drawing.Rectangle]::new(0, 0, $Width, $Height),
            [System.Drawing.Rectangle]::new(0, 0, $Source.Width, $Source.Height),
            [System.Drawing.GraphicsUnit]::Pixel
        )
        $bitmap.Save($Destination, [System.Drawing.Imaging.ImageFormat]::Png)
    }
    finally {
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}

$bannerSource = [System.Drawing.Image]::FromFile($bannerPath)
$launcherIconSource = [System.Drawing.Image]::FromFile($launcherIconPath)
try {
    $artworkTargets = @(
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/store_assets/firetv_launcher_1280x720.png'; Width = 1280; Height = 720 },
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/store_assets/firetv_hero_background_1920x1080.png'; Width = 1920; Height = 1080 },
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/store_assets/banner_320x180.png'; Width = 320; Height = 180 },
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/store_assets/logo_firetv_16x9_1280x720.png'; Width = 1280; Height = 720 },
        [pscustomobject]@{ Source = $launcherIconSource; Path = 'fire-tv-app/store_assets/icon_512x512.png'; Width = 512; Height = 512 },
        [pscustomobject]@{ Source = $launcherIconSource; Path = 'fire-tv-app/store_assets/icon_114x114.png'; Width = 114; Height = 114 },
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/app/src/main/res/drawable/tv_banner.png'; Width = 1280; Height = 720 },
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/app/src/main/res/drawable-hdpi/tv_banner.png'; Width = 240; Height = 135 },
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/app/src/main/res/drawable-xhdpi/tv_banner.png'; Width = 320; Height = 180 },
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/app/src/main/res/drawable-xxhdpi/tv_banner.png'; Width = 480; Height = 270 },
        [pscustomobject]@{ Source = $bannerSource; Path = 'fire-tv-app/app/src/main/res/drawable-xxxhdpi/tv_banner.png'; Width = 640; Height = 360 }
    )

    foreach ($target in $artworkTargets) {
        $destination = Join-Path $repoRoot $target.Path
        Write-ResizedPng -Source $target.Source -Destination $destination -Width $target.Width -Height $target.Height
    }

}
finally {
    $bannerSource.Dispose()
    $launcherIconSource.Dispose()
}

Write-Output 'Updated Fire TV 16:9 banner artwork and derived store artwork; kept the original splash and app icon.'
