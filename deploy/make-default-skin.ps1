Add-Type -AssemblyName System.Drawing
$size = 64
$bmp = New-Object System.Drawing.Bitmap($size, $size)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::Transparent)

function C([string]$hex) { [System.Drawing.ColorTranslator]::FromHtml($hex) }
function Rect($x, $y, $w, $h, $color) {
  $b = New-Object System.Drawing.SolidBrush($color)
  $g.FillRectangle($b, [int]$x, [int]$y, [int]$w, [int]$h)
  $b.Dispose()
}

$hair   = C '#332c4a'
$hairD  = C '#241f36'
$skin   = C '#e2ab7f'
$skinD  = C '#c78e63'
$shirt  = C '#7b46ee'
$shirtD = C '#5f2fd0'
$pants  = C '#45518f'
$pantsD = C '#333d70'
$shoe   = C '#1d2338'
$eyeW   = C '#f4f6ff'
$eyeB   = C '#2f6fd0'

# --- 澶撮儴 ---
Rect 8 0 8 8 $hair          # top
Rect 16 0 8 8 $hairD        # bottom
Rect 24 8 8 8 $hair         # back
Rect 0 8 8 8 $hair          # right
Rect 16 8 8 8 $hair         # left
Rect 8 8 8 8 $skin          # face
Rect 8 8 8 2 $hair          # 鍒樻捣
Rect 8 8 2 3 $hair
Rect 14 8 2 3 $hair
Rect 9 11 2 1 $eyeW
Rect 13 11 2 1 $eyeW
Rect 10 11 1 1 $eyeB
Rect 13 11 1 1 $eyeB
Rect 9 10 2 1 $hairD
Rect 13 10 2 1 $hairD
Rect 11 14 2 1 $skinD

# --- 韬綋锛?x12锛?--
Rect 20 20 8 12 $shirt
Rect 32 20 8 12 $shirt
Rect 16 20 4 12 $shirtD
Rect 28 20 4 12 $shirtD
Rect 20 16 8 4 $shirtD
Rect 28 16 8 4 $shirtD
Rect 22 22 4 1 (C '#22d3ee')
Rect 23 26 2 4 (C '#8b5cf6')

# --- 鍙宠噦 (4x12) ---
Rect 44 20 4 12 $shirt
Rect 52 20 4 12 $shirt
Rect 40 20 4 12 $shirtD
Rect 48 20 4 12 $shirtD
Rect 44 16 4 4 $shirtD
Rect 48 16 4 4 $shirtD
Rect 44 27 4 5 $skin
Rect 52 27 4 5 $skin
Rect 40 27 4 5 $skinD
Rect 48 27 4 5 $skinD

# --- 宸﹁噦 (4x12) ---
Rect 36 52 4 12 $shirt
Rect 44 52 4 12 $shirt
Rect 32 52 4 12 $shirtD
Rect 40 52 4 12 $shirtD
Rect 36 48 4 4 $shirtD
Rect 40 48 4 4 $shirtD
Rect 36 59 4 5 $skin
Rect 44 59 4 5 $skin
Rect 32 59 4 5 $skinD
Rect 40 59 4 5 $skinD

# --- 鍙宠吙 (4x12) ---
Rect 4 20 4 12 $pants
Rect 12 20 4 12 $pants
Rect 0 20 4 12 $pantsD
Rect 8 20 4 12 $pantsD
Rect 4 16 4 4 $pantsD
Rect 8 16 4 4 $pantsD
Rect 4 29 4 3 $shoe
Rect 12 29 4 3 $shoe
Rect 0 29 4 3 $shoe
Rect 8 29 4 3 $shoe

# --- 宸﹁吙 (4x12) ---
Rect 20 52 4 12 $pants
Rect 28 52 4 12 $pants
Rect 16 52 4 12 $pantsD
Rect 24 52 4 12 $pantsD
Rect 20 48 4 4 $pantsD
Rect 24 48 4 4 $pantsD
Rect 20 61 4 3 $shoe
Rect 28 61 4 3 $shoe
Rect 16 61 4 3 $shoe
Rect 24 61 4 3 $shoe

# --- 细节：腰带 + 裤缝 + 鞋底 ---
$belt = C '#221b3d'
$cyan = C '#22d3ee'
Rect 20 31 8 1 $belt
Rect 32 31 8 1 $belt
Rect 7 20 1 12 $pantsD      # 右腿内侧缝
Rect 20 52 1 12 $pantsD     # 左腿内侧缝
Rect 4 31 4 1 $cyan         # 右腿鞋底高光
Rect 12 31 4 1 $cyan
Rect 20 63 4 1 $cyan        # 左腿鞋底高光
Rect 28 63 4 1 $cyan

$out = 'H:\chengxuyuanma\xbed-website\apps\web\public\default-skin.png'
New-Item -ItemType Directory -Force -Path (Split-Path $out) | Out-Null
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Host "saved $out $((Get-Item $out).Length) bytes"

