# Draws the WTerm logo at a given pixel size: a dark rounded square with a
# gradient ">" prompt chevron and a light "_" cursor. Small sizes use
# heavier strokes and drop the fine border so they stay legible.
param([string]$OutDir)
Add-Type -AssemblyName System.Drawing

function New-RoundRect([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = 2 * $r
    $p.AddArc($x, $y, $d, $d, 180, 90)
    $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $p.CloseFigure()
    return $p
}

function Draw-Logo([int]$size, [string]$path) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)
    $s = $size / 100.0   # design space is 100 x 100
    $small = $size -le 32

    # Background: rounded square, slate gradient top -> bottom.
    $inset = if ($small) { 0.0 } else { 2.0 * $s }
    $rect = New-RoundRect $inset $inset ($size - 2 * $inset) ($size - 2 * $inset) (22 * $s)
    $bgRect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
    $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush($bgRect,
        [System.Drawing.Color]::FromArgb(255, 0x25, 0x2f, 0x3f),
        [System.Drawing.Color]::FromArgb(255, 0x0b, 0x10, 0x19), 90.0)
    $g.FillPath($bg, $rect)
    if (-not $small) {
        # Faint top highlight and border for depth at large sizes.
        $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(70, 0x93, 0xc5, 0xfd), [single](1.2 * $s))
        $g.DrawPath($pen, $rect)
    }

    # The word "terminal" fits only from 64 px up; there the prompt moves up.
    $withText = $size -ge 96
    $dy = if ($withText) { -9.0 } else { 0.0 }

    # Chevron ">" with a blue -> cyan gradient.
    $sw = if ($size -le 16) { 15.0 } elseif ($small) { 13.0 } else { 10.5 }
    $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        (New-Object System.Drawing.PointF((22 * $s), ((30 + $dy) * $s))),
        (New-Object System.Drawing.PointF((56 * $s), ((70 + $dy) * $s))),
        [System.Drawing.Color]::FromArgb(255, 0x60, 0xa5, 0xfa),
        [System.Drawing.Color]::FromArgb(255, 0x22, 0xd3, 0xee))
    $chev = New-Object System.Drawing.Pen($grad, [single]($sw * $s))
    $chev.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $chev.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $chev.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $pts = [System.Drawing.PointF[]]@(
        (New-Object System.Drawing.PointF((27 * $s), ((31 + $dy) * $s))),
        (New-Object System.Drawing.PointF((49 * $s), ((50 + $dy) * $s))),
        (New-Object System.Drawing.PointF((27 * $s), ((69 + $dy) * $s))))
    $g.DrawLines($chev, $pts)

    # Cursor "_" bar.
    $barH = if ($size -le 16) { 14.0 } elseif ($small) { 12.0 } else { 9.5 }
    $bar = New-RoundRect (56 * $s) ((71 - $barH + $dy) * $s) (21 * $s) ($barH * $s) ([single]([Math]::Min($barH / 2, 4) * $s))
    $light = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 0xe5, 0xe7, 0xeb))
    $g.FillPath($light, $bar)

    if ($withText) {
        # "terminal" in a monospace face, centered under the prompt.
        $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
        $installed = (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object Name
        $family = @('Cascadia Mono', 'Cascadia Code', 'Consolas') | Where-Object { $installed -contains $_ } | Select-Object -First 1
        $font = New-Object System.Drawing.Font($family, [single](12.5 * $s), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
        $fmt = New-Object System.Drawing.StringFormat
        $fmt.Alignment = [System.Drawing.StringAlignment]::Center
        $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
        $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 0xa8, 0xb3, 0xc4))
        $area = New-Object System.Drawing.RectangleF(0, (72 * $s), $size, (16 * $s))
        $g.DrawString('terminal', $font, $textBrush, $area, $fmt)
        $font.Dispose()
    }

    $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
}

# PNG-compressed ICO (supported since Windows Vista) with every size drawn natively.
function Write-Ico([string[]]$pngs, [int[]]$sizes, [string]$path) {
    $ms = New-Object System.IO.MemoryStream
    $w = New-Object System.IO.BinaryWriter($ms)
    $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$pngs.Count)
    $offset = 6 + 16 * $pngs.Count
    $datas = @()
    for ($i = 0; $i -lt $pngs.Count; $i++) {
        $d = [System.IO.File]::ReadAllBytes($pngs[$i]); $datas += , $d
        $sz = $sizes[$i]; $b = if ($sz -ge 256) { 0 } else { $sz }
        $w.Write([byte]$b); $w.Write([byte]$b); $w.Write([byte]0); $w.Write([byte]0)
        $w.Write([uint16]1); $w.Write([uint16]32)
        $w.Write([uint32]$d.Length); $w.Write([uint32]$offset)
        $offset += $d.Length
    }
    foreach ($d in $datas) { $w.Write($d) }
    $w.Flush()
    [System.IO.File]::WriteAllBytes($path, $ms.ToArray())
}

New-Item -ItemType Directory -Force $OutDir | Out-Null
$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
$pngs = @()
foreach ($sz in $sizes) {
    $p = Join-Path $OutDir "icon-$sz.png"
    Draw-Logo $sz $p
    $pngs += $p
}
Draw-Logo 1024 (Join-Path $OutDir 'appicon.png')
Write-Ico $pngs $sizes (Join-Path $OutDir 'icon.ico')

# Preview sheet: large icon plus every small size at 1:1, on dark and light.
$sheet = New-Object System.Drawing.Bitmap(760, 330)
$g = [System.Drawing.Graphics]::FromImage($sheet)
$g.Clear([System.Drawing.Color]::FromArgb(255, 32, 32, 36))
$g.FillRectangle((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 238, 238, 240))), 300, 165, 460, 165)
$big = [System.Drawing.Image]::FromFile((Join-Path $OutDir 'icon-256.png'))
$g.DrawImage($big, 22, 37, 256, 256); $big.Dispose()
$x = 320
foreach ($sz in @(16, 20, 24, 32, 48, 64, 128)) {
    $im = [System.Drawing.Image]::FromFile((Join-Path $OutDir "icon-$sz.png"))
    $g.DrawImageUnscaled($im, $x, 82 - [int]($sz / 2))
    $g.DrawImageUnscaled($im, $x, 247 - [int]($sz / 2))
    $im.Dispose()
    $x += $sz + 22
}
$sheet.Save((Join-Path $OutDir 'preview.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $sheet.Dispose()
Get-ChildItem $OutDir | Select-Object Name, Length | Format-Table -AutoSize | Out-String
