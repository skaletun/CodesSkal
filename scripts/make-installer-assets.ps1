# Generates the branded bitmaps used by the custom Windows NSIS installer.
# Run: powershell -ExecutionPolicy Bypass -File scripts\make-installer-assets.ps1
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'build'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version

$paper = [System.Drawing.ColorTranslator]::FromHtml('#efeae0')
$surface = [System.Drawing.ColorTranslator]::FromHtml('#f8f4eb')
$ink = [System.Drawing.ColorTranslator]::FromHtml('#211f1a')
$muted = [System.Drawing.ColorTranslator]::FromHtml('#5f594d')
$faint = [System.Drawing.ColorTranslator]::FromHtml('#686154')
$cobalt = [System.Drawing.ColorTranslator]::FromHtml('#1f4b99')
$line = [System.Drawing.ColorTranslator]::FromHtml('#cfc7b7')
$dark = [System.Drawing.ColorTranslator]::FromHtml('#1c1e21')
$cream = [System.Drawing.ColorTranslator]::FromHtml('#f0ece2')
$softGreen = [System.Drawing.ColorTranslator]::FromHtml('#79c49d')

function Font($name, $size, $style = [System.Drawing.FontStyle]::Regular) {
  return [System.Drawing.Font]::new($name, $size, $style, [System.Drawing.GraphicsUnit]::Pixel)
}
function Brush($color) { return [System.Drawing.SolidBrush]::new($color) }
function RoundRect($x, $y, $w, $h, $r) {
  $p = [System.Drawing.Drawing2D.GraphicsPath]::new()
  $d = 2 * $r
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}
function Draw-BrandMark($g, $x, $y, $size) {
  $path = RoundRect $x $y $size $size ([Math]::Max(2, $size * 0.09))
  $g.FillPath((Brush $cobalt), $path)
  $font = Font 'Segoe UI' ($size * 0.68) ([System.Drawing.FontStyle]::Bold)
  $sf = [System.Drawing.StringFormat]::new()
  $sf.Alignment = [System.Drawing.StringAlignment]::Center
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $g.DrawString('C', $font, (Brush $cream), ([System.Drawing.RectangleF]::new($x, ($y - $size * 0.015), $size, $size)), $sf)
  $font.Dispose()
}
function Draw-Wordmark($g, $x, $y) {
  $g.DrawString('Codes', (Font 'Segoe UI' 17 ([System.Drawing.FontStyle]::Bold)), (Brush $ink), $x, $y)
  $g.DrawString('Skal', (Font 'Georgia' 19 ([System.Drawing.FontStyle]::Bold)), (Brush $ink), ($x + 51), ($y - 1))
}
function Make-Welcome($name) {
  $bmp = [System.Drawing.Bitmap]::new(496, 306, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear($paper)
  # Top brand bar
  Draw-BrandMark $g 22 17 24
  Draw-Wordmark $g 53 19
  $verFont = Font 'Consolas' 9.5
  $g.DrawString("v$version  ·  WINDOWS x64", $verFont, (Brush $muted), 358, 24)
  $g.DrawLine(([System.Drawing.Pen]::new($line, 1)), 22, 54, 474, 54)
  # Headline
  $g.DrawString('Локальный ИИ-агент', (Font 'Georgia' 27), (Brush $ink), 21, 66)
  $g.DrawString('для вашего кода.', (Font 'Georgia' 27), (Brush $ink), 21, 99)
  $g.DrawString('Читает код, правит файлы, запускает тесты.', (Font 'Segoe UI' 10.5), (Brush $muted), 23, 143)
  $g.DrawString('Видит экран и слышит звук. Код — только вашей модели.', (Font 'Segoe UI' 10.5), (Brush $muted), 23, 160)
  # Feature chips as plain text rows with cobalt ticks
  $g.DrawString('✓', (Font 'Segoe UI' 10.5 ([System.Drawing.FontStyle]::Bold)), (Brush $cobalt), 23, 184)
  $g.DrawString('MCP Registry · Skills · Claude-плагины', (Font 'Segoe UI' 9.5), (Brush $ink), 41, 185)
  # Dark terminal card (right)
  $card = RoundRect 334 66 140 108 5
  $g.FillPath((Brush $dark), $card)
  $g.DrawLine(([System.Drawing.Pen]::new($cobalt, 2)), 349, 67, 390, 67)
  $g.DrawString('CodesSkal', (Font 'Georgia' 13.5), (Brush $cream), 347, 79)
  $g.DrawString('● агент готов', (Font 'Consolas' 8), (Brush $softGreen), 347, 101)
  $g.DrawString('> проверить проект', (Font 'Consolas' 8), (Brush $cream), 347, 118)
  $g.DrawString('> собрать заметки', (Font 'Consolas' 8), (Brush $cream), 347, 132)
  $g.DrawString('✓ тесты пройдены', (Font 'Consolas' 8), (Brush $softGreen), 347, 146)
  # Path label + reserved controls
  $g.DrawString('Папка установки', (Font 'Segoe UI' 9.5 ([System.Drawing.FontStyle]::Bold)), (Brush $muted), 23, 207)
  $g.DrawString('Ярлыки: меню «Пуск» и рабочий стол  ·  Бесплатное обновление из каналов Global / Latest', (Font 'Segoe UI' 8.5), (Brush $faint), 23, 276)
  $g.Dispose()
  $bmp.Save((Join-Path $out $name), [System.Drawing.Imaging.ImageFormat]::Bmp)
  $bmp.Dispose()
}
function Make-Finish($name) {
  $bmp = [System.Drawing.Bitmap]::new(496, 306, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear($paper)
  Draw-BrandMark $g 22 17 24
  Draw-Wordmark $g 53 19
  $g.DrawString("v$version  ·  WINDOWS x64", (Font 'Consolas' 9.5), (Brush $muted), 358, 24)
  $g.DrawLine(([System.Drawing.Pen]::new($line, 1)), 22, 54, 474, 54)
  $g.DrawString('Готово.', (Font 'Georgia' 36), (Brush $ink), 21, 76)
  $g.DrawString('CodesSkal установлен на этот компьютер.', (Font 'Segoe UI' 11.5 ([System.Drawing.FontStyle]::Bold)), (Brush $ink), 23, 139)
  $g.DrawString('Локальные аудиомодели уже внутри: Whisper для речи и AST для прослушивания музыки.', (Font 'Segoe UI' 9.5), (Brush $muted), 23, 161)
  $g.DrawString('Настроить провайдера, плагины и канал обновлений можно в самом приложении.', (Font 'Segoe UI' 9.5), (Brush $muted), 23, 177)
  $card = RoundRect 23 213 450 62 4
  $g.FillPath((Brush $surface), $card)
  $g.DrawLine(([System.Drawing.Pen]::new($line, 1)), 23, 213, 473, 213)
  $g.DrawString('Дальше', (Font 'Consolas' 8.5 ([System.Drawing.FontStyle]::Bold)), (Brush $cobalt), 37, 225)
  $g.DrawString('1. Выберите модель в «Настройки → Модель и провайдеры»', (Font 'Segoe UI' 9), (Brush $muted), 37, 242)
  $g.DrawString('2. Установите плагины и навыки в «Плагины и навыки» или в Маркетплейсе', (Font 'Segoe UI' 9), (Brush $muted), 37, 256)
  $g.Dispose()
  $bmp.Save((Join-Path $out $name), [System.Drawing.Imaging.ImageFormat]::Bmp)
  $bmp.Dispose()
}
function Make-Header($name) {
  $bmp = [System.Drawing.Bitmap]::new(150, 57, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear($paper)
  Draw-BrandMark $g 8 16 24
  Draw-Wordmark $g 39 18
  $g.Dispose()
  $bmp.Save((Join-Path $out $name), [System.Drawing.Imaging.ImageFormat]::Bmp)
  $bmp.Dispose()
}
function Make-Sidebar($name) {
  $bmp = [System.Drawing.Bitmap]::new(164, 314, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear($cobalt)
  Draw-BrandMark $g 17 23 28
  $g.DrawString('Codes', (Font 'Segoe UI' 19 ([System.Drawing.FontStyle]::Bold)), (Brush $cream), 52, 26)
  $g.DrawString('Skal', (Font 'Georgia' 21 ([System.Drawing.FontStyle]::Bold)), (Brush $cream), 110, 24)
  $g.DrawLine(([System.Drawing.Pen]::new([System.Drawing.ColorTranslator]::FromHtml('#9eb5e4'), 1)), 18, 72, 146, 72)
  $g.DrawString('Локальный', (Font 'Georgia' 22), (Brush $cream), 17, 94)
  $g.DrawString('ИИ-агент', (Font 'Georgia' 22), (Brush $cream), 17, 121)
  $g.DrawString('для вашего кода', (Font 'Georgia' 16), (Brush ([System.Drawing.ColorTranslator]::FromHtml('#d7e2f7'))), 17, 151)
  $g.DrawString('MCP  ·  Skills  ·  Plugins', (Font 'Consolas' 8.5), (Brush ([System.Drawing.ColorTranslator]::FromHtml('#d7e2f7'))), 18, 202)
  $g.DrawString('Windows x64  ·  v' + $version, (Font 'Consolas' 8), (Brush ([System.Drawing.ColorTranslator]::FromHtml('#b7c8e8'))), 18, 282)
  $g.Dispose()
  $bmp.Save((Join-Path $out $name), [System.Drawing.Imaging.ImageFormat]::Bmp)
  $bmp.Dispose()
}
Make-Welcome 'skald-welcome.bmp'
Make-Finish 'skald-finish.bmp'
Make-Header 'installerHeader.bmp'
Make-Sidebar 'uninstallerSidebar.bmp'
Get-ChildItem $out -Filter *.bmp | ForEach-Object { Write-Host ("{0}: {1} bytes" -f $_.Name, $_.Length) }

