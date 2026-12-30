param(
  [int]$Port = 0,
  [int]$ParentPid = 0,
  [int]$IntervalMs = 8,
  [switch]$RestoreOnly,
  [switch]$InfoOnly,
  [switch]$CursorOnly,
  [string]$TouchFile = ""
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

if (-not $TouchFile) { $TouchFile = Join-Path $env:USERPROFILE '.dsh\dsh-screen-pet\touch.json' }
$script:TouchDir = Split-Path -Parent $TouchFile

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class DockNative {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static int[] Cursor() {
    POINT p;
    GetCursorPos(out p);
    return new int[] { p.X, p.Y };
  }
  public static IntPtr[] FindPetWindows() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, sb.Capacity);
      var t = sb.ToString();
      if (t.IndexOf("dsh-pet", StringComparison.OrdinalIgnoreCase) >= 0) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }
  public static void ShowAll(IntPtr[] handles, int cmd) {
    if (handles == null) return;
    foreach (var h in handles) { if (h != IntPtr.Zero) ShowWindow(h, cmd); }
  }
  public static bool CursorOnPet(int x, int y) {
    bool found = false;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, sb.Capacity);
      var t = sb.ToString();
      if (t.IndexOf("dsh-pet", StringComparison.OrdinalIgnoreCase) >= 0) {
        RECT r;
        if (GetWindowRect(h, out r) && x >= r.Left && x < r.Right && y >= r.Top && y < r.Bottom) { found = true; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static void MakeLayeredClickThrough(IntPtr hWnd) {
    int ex = GetWindowLong(hWnd, -20);
    ex |= 0x00000020 | 0x08000000 | 0x00080000;
    SetWindowLong(hWnd, -20, ex);
  }
  public static void BringTopmost(IntPtr hWnd) {
    SetWindowPos(hWnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
  }
  public static int[] UnionPetRect() {
    int L = int.MaxValue, T = int.MaxValue, R = int.MinValue, B = int.MinValue;
    bool any = false;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, sb.Capacity);
      var t = sb.ToString();
      if (t.IndexOf("dsh-pet", StringComparison.OrdinalIgnoreCase) >= 0) {
        RECT r;
        if (GetWindowRect(h, out r)) {
          any = true;
          L = Math.Min(L, r.Left); T = Math.Min(T, r.Top);
          R = Math.Max(R, r.Right); B = Math.Max(B, r.Bottom);
        }
      }
      return true;
    }, IntPtr.Zero);
    if (!any) return null;
    return new int[] { L, T, R, B };
  }
}
"@

[void][DockNative]::SetProcessDPIAware()

if ($InfoOnly) {
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  Write-Output ("{0},{1},{2},{3}" -f $b.X, $b.Y, $b.Width, $b.Height)
  exit 0
}

if ($CursorOnly) {
  $cur = [DockNative]::Cursor()
  Write-Output ("{0},{1}" -f $cur[0], $cur[1])
  exit 0
}

if ($RestoreOnly) {
  $all = @()
  $all += [DockNative]::FindPetWindows()
  $hiddenFile = Join-Path $script:TouchDir 'dock-hidden.txt'
  if (Test-Path -LiteralPath $hiddenFile) {
    try {
      foreach ($line in [System.IO.File]::ReadAllLines($hiddenFile)) {
        if ($line -match '^[0-9a-fA-F]+$') {
          $v = [Convert]::ToInt64($line, 16)
          $all += (New-Object System.IntPtr -ArgumentList $v)
        }
      }
    } catch {}
    try { Remove-Item -LiteralPath $hiddenFile -Force -ErrorAction SilentlyContinue } catch {}
  }
  if ($all.Count -gt 0) { [DockNative]::ShowAll([IntPtr[]]$all, 5) }
  exit 0
}

function Read-Settings {
  try {
    $txt = [System.IO.File]::ReadAllText($TouchFile, [System.Text.Encoding]::UTF8)
    return ($txt | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Test-Truthy($v, $default) {
  if ($null -eq $v) { return $default }
  if ($v -is [bool]) { return $v }
  return $default
}

function Read-DragSignal {
  try {
    $f = Join-Path $script:TouchDir 'dock-drag.json'
    if (-not [System.IO.File]::Exists($f)) { return $false }
    $txt = [System.IO.File]::ReadAllText($f, [System.Text.Encoding]::UTF8)
    return ($txt -match '"active"\s*:\s*true')
  } catch {
    return $false
  }
}

function Clear-DragSignal {
  try {
    $f = Join-Path $script:TouchDir 'dock-drag.json'
    [System.IO.File]::WriteAllText($f, '{"active":false,"x":0,"y":0,"at":0}', (New-Object System.Text.UTF8Encoding($false)))
  } catch {}
}

# These strings are kept as codepoints so the script stays ASCII-only for Windows PowerShell 5.1.
$script:txtCheck = [string][char]0x2713 + ' '
$script:txtDocked = $script:txtCheck + -join ([char[]]@(0x5DF2,0x505C,0x9760,0x20,0x00B7,0x20,0x70B9,0x51FB,0x56FE,0x6807,0x6062,0x590D,0x684C,0x5BA0))
$script:txtConfigured = $script:txtCheck + -join ([char[]]@(0x4F4D,0x7F6E,0x5DF2,0x8BBE,0x5B9A,0x20,0x00B7,0x20,0x62D6,0x5230,0x8FB9,0x7F18,0x677E,0x624B,0x505C,0x9760))
$script:txtRestored = $script:txtCheck + -join ([char[]]@(0x5DF2,0x6062,0x590D,0x684C,0x5BA0))
$script:txtZone = $script:txtCheck + -join ([char[]]@(0x677E,0x624B,0x5373,0x53EF,0x505C,0x9760))

$script:hidden = @()
$script:hiddenFile = Join-Path $script:TouchDir 'dock-hidden.txt'
function Save-Hidden {
  try {
    if ($script:hidden -and $script:hidden.Count -gt 0) {
      $lines = @()
      foreach ($h in $script:hidden) { $lines += ('{0:x}' -f $h.ToInt64()) }
      [System.IO.File]::WriteAllLines($script:hiddenFile, [string[]]$lines)
    } else {
      Remove-Item -LiteralPath $script:hiddenFile -Force -ErrorAction SilentlyContinue
    }
  } catch {}
}

function Hide-PetWindows {
  try {
    $wins = [DockNative]::FindPetWindows()
    if ($wins -and $wins.Length -gt 0) {
      [DockNative]::ShowAll($wins, 0)
      foreach ($w in $wins) { $script:hidden = @($script:hidden) + $w }
      Save-Hidden
    }
  } catch {}
}

function Restore-PetWindows {
  try {
    if ($script:hidden -and $script:hidden.Count -gt 0) {
      [DockNative]::ShowAll([IntPtr[]]$script:hidden, 5)
    }
  } catch {}
  $script:hidden = @()
  try { Remove-Item -LiteralPath $script:hiddenFile -Force -ErrorAction SilentlyContinue } catch {}
}

function Invoke-PetRestoreAnim {
  try {
    if ($Port -le 0) { return }
    $body = '{"name":"\u70b9\u51fb\u56de\u5e94-\u5f00\u5fc3\u8dc3\u52a8"}'
    $uri = "http://127.0.0.1:$Port/dsh-pet-7340/anim?pet=main&surface=desktop"
    $r = Invoke-RestMethod -Method Post -Uri $uri -ContentType 'application/json' -Body $body -TimeoutSec 3
    if ($r -and $r.ok) { Write-Output ("restore anim ok: " + $r.playbackId) }
  } catch {}
}

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.ShowInTaskbar = $false
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(255, 77, 107, 254)
$form.Cursor = [System.Windows.Forms.Cursors]::Hand
try {
  $dbProp = [System.Windows.Forms.Control].GetProperty('DoubleBuffered', [System.Reflection.BindingFlags]'Instance,NonPublic')
  if ($dbProp) { $dbProp.SetValue($form, $true, $null) }
} catch {}
$form.Add_MouseClick({
  param($s, $e)
  if ($Port -gt 0) {
    try {
      if ($script:docked) {
        Invoke-RestMethod -Method Post -Uri ("http://127.0.0.1:$Port/dsh-screen-pet/dock/undock") -ContentType 'application/json' -Body '{}' -TimeoutSec 3 | Out-Null
      } else {
        Invoke-RestMethod -Method Post -Uri ("http://127.0.0.1:$Port/dsh-screen-pet/dock/park") -ContentType 'application/json' -Body '{}' -TimeoutSec 3 | Out-Null
      }
    } catch {}
  }
})

$toast = New-Object System.Windows.Forms.Form
$toast.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$toast.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$toast.ShowInTaskbar = $false
$toast.TopMost = $true
$toast.BackColor = [System.Drawing.Color]::White
$toast.Padding = New-Object System.Windows.Forms.Padding(4)
$toastLabel = New-Object System.Windows.Forms.Label
$toastLabel.Dock = [System.Windows.Forms.DockStyle]::Fill
$toastLabel.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$toastLabel.ForeColor = [System.Drawing.Color]::White
$toastLabel.BackColor = [System.Drawing.Color]::FromArgb(255, 92, 24)
try {
  $toastLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', [single]20, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Point)
} catch {}
$toast.Controls.Add($toastLabel)

$script:vortexSize = 540
$vortex = New-Object System.Windows.Forms.Form
$vortex.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$vortex.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$vortex.ShowInTaskbar = $false
$vortex.TopMost = $true
$vortex.BackColor = [System.Drawing.Color]::FromArgb(255, 0, 255)
$vortex.TransparencyKey = [System.Drawing.Color]::FromArgb(255, 0, 255)
$vortex.Opacity = 0.0
$vortex.Size = New-Object System.Drawing.Size($script:vortexSize, $script:vortexSize)
try {
  $dbPropV = [System.Windows.Forms.Control].GetProperty('DoubleBuffered', [System.Reflection.BindingFlags]'Instance,NonPublic')
  if ($dbPropV) { $dbPropV.SetValue($vortex, $true, $null) }
} catch {}
$null = $vortex.Handle
try { [DockNative]::MakeLayeredClickThrough($vortex.Handle) } catch {}
$script:vortexBmp = New-Object System.Drawing.Bitmap($script:vortexSize, $script:vortexSize, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$vortex.Add_Paint({
  param($s, $e)
  if ($script:vortexBmp) {
    try { $e.Graphics.DrawImageUnscaled($script:vortexBmp, 0, 0) } catch {}
  }
})

$script:bmp = $null
$script:iconSig = ''
$script:lastSize = 0
$script:shown = $false
$script:docked = $false
$script:curOpacity = 0.0
$script:previewUntil = 0
$script:uiInit = $false
$script:lastUiEdge = ''
$script:lastUiOffset = -1.0
$script:lastUiSize = -1
$script:lastUiOpacity = -1.0
$script:toastShown = $false
$script:toastStart = 0
$script:toastUntil = 0
$script:toastText = ''
$script:effectStart = 0
$script:effectUntil = 0
$script:effectKind = ''
$script:zoneIn = $false
$script:zoneSuppressDock = $false
$script:zoneSuppressUntil = 0
$script:nextDragRead = 0
$script:dragSignalDirty = $false
$script:vortexShown = $false
$script:vortexForStart = -1
$script:vortexCenterX = 0
$script:vortexCenterY = 0
$script:vortexNextDraw = 0

function Show-Toast([string]$text, [int]$durationMs) {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $script:toastText = $text
  $script:toastStart = $now
  $script:toastUntil = $now + $durationMs
  $toastLabel.Text = $text
  try {
    $g = $toast.CreateGraphics()
    $sz = $g.MeasureString($text, $toastLabel.Font)
    $g.Dispose()
    $w = [int][Math]::Ceiling($sz.Width) + 88
    if ($w -lt 480) { $w = 480 }
    $h = [int][Math]::Ceiling($sz.Height) + 44
    $toast.Size = New-Object System.Drawing.Size($w, $h)
  } catch {
    $toast.Size = New-Object System.Drawing.Size(560, 96)
  }
}

function Trigger-Effect([string]$kind, [string]$text, [int]$durationMs) {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $script:effectKind = $kind
  $script:effectStart = $now
  $script:effectUntil = $now + [Math]::Min($durationMs, 1300)
  Show-Toast $text $durationMs
}

function Start-EffectOnly([string]$kind, [int]$durationMs) {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $script:effectKind = $kind
  $script:effectStart = $now
  $script:effectUntil = $now + [Math]::Min($durationMs, 1300)
}

function Get-VortexCenter([int]$fallbackX, [int]$fallbackY) {
  try {
    $pr = [DockNative]::UnionPetRect()
    if ($pr -and $pr.Length -ge 4) {
      return @([int](($pr[0] + $pr[2]) / 2), [int](($pr[1] + $pr[3]) / 2))
    }
  } catch {}
  return @($fallbackX, $fallbackY)
}

function Draw-VortexFrame([double]$phase, [double]$spinPhase = -1.0) {
  if (-not $script:vortexBmp) { return }
  $g = [System.Drawing.Graphics]::FromImage($script:vortexBmp)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::None
    $g.Clear([System.Drawing.Color]::FromArgb(255, 0, 255))
    $S = $script:vortexSize
    $c = [single]($S / 2.0)
    $Rmax = [double]($S / 2.0 - 34)
    $pi2 = [Math]::PI * 2.0
    $rot = $phase * $pi2 * 2.2
    $scale = 1.0 - 0.78 * $phase
    if ($spinPhase -ge 0) {
      $rot = $spinPhase * $pi2 * 2.2
      $scale = 0.92
    }
    if ($script:effectKind -eq 'restored') {
      $rot = -$phase * $pi2 * 2.2
      $scale = 0.28 + 0.72 * $phase
    }
    $penArm1 = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 24, 38, 110), [single]34)
    $penArm2 = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 16, 22, 70), [single]28)
    foreach ($ap in @($penArm1, $penArm2)) {
      $ap.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
      $ap.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
      $ap.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    }
    $penC = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 120, 220, 255), [single]2.5)
    $brushDot = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 170, 235, 255))
    $brushCore = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 8, 12, 40))
    try {
      $steps = 60
      $arms = 4
      for ($arm = 0; $arm -lt $arms; $arm++) {
        $center = New-Object 'System.Drawing.PointF[]' ($steps + 1)
        for ($i = 0; $i -le $steps; $i++) {
          $s = $i / [double]$steps
          $r = $Rmax * $scale * (1.0 - 0.86 * $s)
          $ang = $arm * ($pi2 / $arms) + $rot + $s * ($pi2 * 1.55)
          $px = $c + [Math]::Cos($ang) * $r
          $py = $c + [Math]::Sin($ang) * $r
          $center[$i] = New-Object System.Drawing.PointF([single]$px, [single]$py)
        }
        $armPen = $penArm1
        if (($arm % 2) -eq 1) { $armPen = $penArm2 }
        $g.DrawLines($armPen, $center)
        $g.DrawLines($penC, $center)
      }
      $dots = 26
      for ($j = 0; $j -lt $dots; $j++) {
        $t = (($j / [double]$dots) + $phase * 1.1) % 1.0
        $r = $Rmax * $scale * (1.0 - 0.9 * $t)
        $ang = $j * ($pi2 / $dots) * 1.7 + $rot * 1.4 + $t * ($pi2 * 1.9)
        $px = $c + [Math]::Cos($ang) * $r
        $py = $c + [Math]::Sin($ang) * $r
        $dr = [single](1.8 + 4.5 * (1.0 - $t))
        $g.FillEllipse($brushDot, [single]($px - $dr), [single]($py - $dr), [single]($dr * 2.0), [single]($dr * 2.0))
      }
      $coreR = [single]((22.0 + 38.0 * (1.0 - $phase)) * (0.4 + 0.6 * $scale))
      $g.FillEllipse($brushCore, [single]($c - $coreR), [single]($c - $coreR), [single]($coreR * 2.0), [single]($coreR * 2.0))
      $g.DrawEllipse($penC, [single]($c - $coreR), [single]($c - $coreR), [single]($coreR * 2.0), [single]($coreR * 2.0))
    } finally {
      $penArm1.Dispose(); $penArm2.Dispose(); $penC.Dispose(); $brushDot.Dispose(); $brushCore.Dispose()
    }
  } finally {
    $g.Dispose()
  }
}

function Get-IconFile {
  try {
    $files = @(Get-ChildItem -LiteralPath $script:TouchDir -Filter 'dock-icon.*' -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -match '^\.(png|jpe?g|gif|bmp|webp)$' })
    if ($files.Count -gt 0) { return ($files | Sort-Object LastWriteTime -Descending | Select-Object -First 1) }
  } catch {}
  return $null
}

function Build-IconBitmap([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::FromArgb(0, 0, 0, 0))
  $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 77, 107, 254))
  $g.FillEllipse($brush, 0, 0, $size - 1, $size - 1)
  $brush.Dispose()
  $iconFile = Get-IconFile
  $drawn = $false
  if ($iconFile) {
    try {
      $bytes = [System.IO.File]::ReadAllBytes($iconFile.FullName)
      $ms = New-Object System.IO.MemoryStream(, $bytes)
      $img = [System.Drawing.Image]::FromStream($ms)
      $path = New-Object System.Drawing.Drawing2D.GraphicsPath
      $path.AddEllipse(0, 0, $size - 1, $size - 1)
      $g.SetClip($path)
      $pad = [int][Math]::Max(2, $size * 0.06)
      $g.DrawImage($img, $pad, $pad, $size - 2 * $pad, $size - 2 * $pad)
      $g.ResetClip()
      $path.Dispose()
      $img.Dispose()
      $ms.Dispose()
      $drawn = $true
    } catch {}
  }
  if (-not $drawn) {
    $fontSize = [single][Math]::Max(10, $size * 0.46)
    $font = New-Object System.Drawing.Font('Microsoft YaHei UI', $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $white = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
    $fmt = New-Object System.Drawing.StringFormat
    $fmt.Alignment = [System.Drawing.StringAlignment]::Center
    $fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
    $rect = New-Object System.Drawing.RectangleF(0, 0, $size, $size)
    $text = [string][char]0x9C7C
    $g.DrawString($text, $font, $white, $rect, $fmt)
    $fmt.Dispose()
    $white.Dispose()
    $font.Dispose()
  }
  $g.Dispose()
  return $bmp
}

function Set-FormIconBitmap($bmp, [int]$size) {
  $form.BackgroundImage = $bmp
  $form.BackgroundImageLayout = [System.Windows.Forms.ImageLayout]::Stretch
  $path2 = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path2.AddEllipse(0, 0, $size - 1, $size - 1)
  $region = New-Object System.Drawing.Region($path2)
  $form.Region = $region
  $path2.Dispose()
}

function Build-Icon([int]$size) {
  $bmp = Build-IconBitmap $size
  $old = $script:bmp
  $script:bmp = $bmp
  if ($old) { try { $old.Dispose() } catch {} }
  Set-FormIconBitmap $bmp $size
}

$script:lastHideAt = 0
$script:wasActive = $false
$script:dragActive = $false
$script:lastActive = $false
$script:lastConfigured = $false
$script:firstSettings = $true
$script:nextSettingsRead = 0
$script:nextParentCheck = 0
$script:nextIconCheck = 0
$script:settings = $null
Clear-DragSignal
try {
  while ($true) {
    [System.Windows.Forms.Application]::DoEvents()
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($ParentPid -gt 0 -and $nowMs -ge $script:nextParentCheck) {
      $script:nextParentCheck = $nowMs + 1000
      $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
      if (-not $parent) { break }
    }
    if ($null -eq $script:settings -or $nowMs -ge $script:nextSettingsRead) {
      $script:nextSettingsRead = $nowMs + 100
      $fresh = Read-Settings
      if ($null -ne $fresh) { $script:settings = $fresh }
    }
    $s = $script:settings
    if ($null -eq $s) { Start-Sleep -Milliseconds $IntervalMs; continue }
    $enabled = Test-Truthy $s.dockEnabled $false
    if (-not $enabled) { break }
    $active = Test-Truthy $s.dockActive $false
    $configured = Test-Truthy $s.dockConfigured $false

    if ($script:firstSettings) {
      $script:lastActive = $active
      $script:lastConfigured = $configured
      $script:firstSettings = $false
      if ($active) {
        Trigger-Effect 'docked' $script:txtDocked 3500
      } elseif ($configured) {
        Trigger-Effect 'configured' $script:txtConfigured 3500
      }
    } else {
      if ($active -and -not $script:lastActive) {
        if ($script:zoneSuppressDock -and $nowMs -le $script:zoneSuppressUntil) {
          Show-Toast $script:txtDocked 3500
          $script:zoneSuppressDock = $false
          $script:zoneSuppressUntil = 0
        } else {
          $script:zoneSuppressDock = $false
          $script:zoneSuppressUntil = 0
          Trigger-Effect 'docked' $script:txtDocked 3500
        }
      } elseif ($configured -and -not $script:lastConfigured -and -not $active) {
        Trigger-Effect 'configured' $script:txtConfigured 3500
      } elseif ((-not $active) -and $script:lastActive) {
        Trigger-Effect 'restored' $script:txtRestored 2600
      }
      $script:lastActive = $active
      $script:lastConfigured = $configured
    }

    $size = 64
    if ($null -ne $s.dockIconSize) {
      try { $size = [int]$s.dockIconSize } catch {}
    }
    if ($size -lt 16) { $size = 16 }
    if ($size -gt 256) { $size = 256 }
    $opacity = 0.0
    if ($null -ne $s.dockIconOpacity) {
      try { $opacity = [double]$s.dockIconOpacity } catch {}
    }
    if ($opacity -lt 0) { $opacity = 0 }
    if ($opacity -gt 1) { $opacity = 1 }
    $edge = 'right'
    if ($s.dockEdge -is [string] -and @('top', 'right', 'bottom', 'left') -contains $s.dockEdge) { $edge = $s.dockEdge }
    $offset = 0.5
    if ($null -ne $s.dockOffset) {
      try { $offset = [double]$s.dockOffset } catch {}
    }
    if ($offset -lt 0) { $offset = 0 }
    if ($offset -gt 1) { $offset = 1 }
    $posMode = 'fixed'
    if ($s.dockPositionMode -is [string] -and $s.dockPositionMode -eq 'follow') { $posMode = 'follow' }

    if (-not $script:uiInit) {
      $script:uiInit = $true
      $script:lastUiEdge = $edge
      $script:lastUiOffset = $offset
      $script:lastUiSize = $size
      $script:lastUiOpacity = $opacity
    } else {
      if ($edge -ne $script:lastUiEdge -or $offset -ne $script:lastUiOffset -or $size -ne $script:lastUiSize -or $opacity -ne $script:lastUiOpacity) {
        $script:previewUntil = $nowMs + 4500
      }
      $script:lastUiEdge = $edge
      $script:lastUiOffset = $offset
      $script:lastUiSize = $size
      $script:lastUiOpacity = $opacity
    }

    if ($size -ne $script:lastSize) { $script:nextIconCheck = 0 }
    if ($nowMs -ge $script:nextIconCheck) {
      $script:nextIconCheck = $nowMs + 400
      $iconFile = Get-IconFile
      $sig = ''
      if ($iconFile) { $sig = $iconFile.FullName + '|' + $iconFile.LastWriteTimeUtc.Ticks }
      if ($size -ne $script:lastSize -or $sig -ne $script:iconSig) {
        if ($script:uiInit -and $size -eq $script:lastSize -and $sig -ne $script:iconSig) {
          $script:previewUntil = $nowMs + 4500
        }
        Build-Icon $size
        $script:lastSize = $size
        $script:iconSig = $sig
      }
    }

    $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $cur = [DockNative]::Cursor()
    $leftDown = (([int][DockNative]::GetAsyncKeyState(1)) -band 0x8000) -ne 0
    if ($nowMs -ge $script:nextDragRead) {
      $script:nextDragRead = $nowMs + 40
      $reportedDrag = Read-DragSignal
      $nextDrag = $leftDown -and $reportedDrag
      if ($nextDrag -and -not $script:dragActive) {
        $script:zoneIn = $false
        $script:zoneSuppressDock = $false
        $script:zoneSuppressUntil = 0
      }
      $script:dragActive = $nextDrag
    }
    if ($leftDown) {
      if ($script:dragActive) { $script:dragSignalDirty = $true }
    } else {
      if ($script:dragActive) { $script:dragSignalDirty = $true }
      if ($script:dragSignalDirty) {
        Clear-DragSignal
        $script:dragSignalDirty = $false
      }
      if ($script:zoneIn -and $script:effectKind -eq 'zone') {
        Start-EffectOnly 'docked' 3500
        $script:zoneSuppressDock = $true
        $script:zoneSuppressUntil = $nowMs + 3500
      }
      $script:dragActive = $false
      $script:zoneIn = $false
    }
    $useEdge = $edge
    $useOffset = $offset
    if ($script:dragActive -and ($posMode -eq 'follow' -or -not $configured)) {
      $dl = $cur[0] - $area.Left
      $dr = $area.Right - $cur[0]
      $dt = $cur[1] - $area.Top
      $db = $area.Bottom - $cur[1]
      $useEdge = 'right'
      $best = $dr
      if ($dl -lt $best) { $best = $dl; $useEdge = 'left' }
      if ($dt -lt $best) { $best = $dt; $useEdge = 'top' }
      if ($db -lt $best) { $useEdge = 'bottom' }
      if ($useEdge -eq 'left' -or $useEdge -eq 'right') {
        $useOffset = ($cur[1] - $area.Top) / [double][Math]::Max(1, $area.Height)
      } else {
        $useOffset = ($cur[0] - $area.Left) / [double][Math]::Max(1, $area.Width)
      }
      if ($useOffset -lt 0) { $useOffset = 0 }
      if ($useOffset -gt 1) { $useOffset = 1 }
    }

    $margin = 8
    $x = $area.Left
    $y = $area.Top
    if ($useEdge -eq 'left') {
      $x = $area.Left + $margin
      $y = $area.Top + [int][Math]::Round($useOffset * [Math]::Max(0, $area.Height - $size - 2 * $margin)) + $margin
    } elseif ($useEdge -eq 'right') {
      $x = $area.Right - $size - $margin
      $y = $area.Top + [int][Math]::Round($useOffset * [Math]::Max(0, $area.Height - $size - 2 * $margin)) + $margin
    } elseif ($useEdge -eq 'top') {
      $x = $area.Left + [int][Math]::Round($useOffset * [Math]::Max(0, $area.Width - $size - 2 * $margin)) + $margin
      $y = $area.Top + $margin
    } else {
      $x = $area.Left + [int][Math]::Round($useOffset * [Math]::Max(0, $area.Width - $size - 2 * $margin)) + $margin
      $y = $area.Bottom - $size - $margin
    }

    if ($script:dragActive) {
      if ($posMode -eq 'fixed' -and $configured) {
        # Fixed mode: only trigger once the dragged pet reaches the vortex
        # around the fixed dock icon, not merely anywhere near a screen edge.
        $icx = $x + [double]$size / 2.0
        $icy = $y + [double]$size / 2.0
        $zdx = [double]$cur[0] - $icx
        $zdy = [double]$cur[1] - $icy
        $vortexRadius = [double]($script:vortexSize / 2)
        $inZone = (($zdx * $zdx + $zdy * $zdy) -le ($vortexRadius * $vortexRadius))
      } else {
        $dzL = $cur[0] - $area.Left
        $dzR = $area.Right - $cur[0]
        $dzT = $cur[1] - $area.Top
        $dzB = $area.Bottom - $cur[1]
        $dzNearest = $dzR
        if ($dzL -lt $dzNearest) { $dzNearest = $dzL }
        if ($dzT -lt $dzNearest) { $dzNearest = $dzT }
        if ($dzB -lt $dzNearest) { $dzNearest = $dzB }
        $inZone = ($dzNearest -le 200)
      }
      if ($inZone -and -not $script:zoneIn) {
        $script:zoneSuppressDock = $true
        $script:zoneSuppressUntil = $nowMs + 2500
        Trigger-Effect 'zone' $script:txtZone 2000
      }
      $script:zoneIn = $inZone
    } else {
      $script:zoneIn = $false
    }

    $inEffect = $nowMs -lt $script:effectUntil
    $phase = 0.0
    $zoneHold = $false
    if ($script:effectKind -eq 'zone') {
      if ($script:dragActive -and $script:zoneIn -and $leftDown) {
        $zoneHold = $true
        $inEffect = $true
      } else {
        $inEffect = $false
      }
    }
    if ($inEffect) {
      if ($zoneHold) {
        $phase = 0.12
      } else {
        $elapsed = $nowMs - $script:effectStart
        $dur = [Math]::Max(1, $script:effectUntil - $script:effectStart)
        $phase = [Math]::Min(1.0, $elapsed / [double]$dur)
      }
    }
    if ($form.Width -ne $size -or $form.Height -ne $size) {
      $form.Bounds = New-Object System.Drawing.Rectangle($x, $y, $size, $size)
    } elseif ($form.Left -ne $x -or $form.Top -ne $y) {
      $form.Location = New-Object System.Drawing.Point($x, $y)
    }
    $hover = ($cur[0] -ge $x -and $cur[0] -lt ($x + $size) -and $cur[1] -ge $y -and $cur[1] -lt ($y + $size))
    $forceShow = $script:dragActive -or (-not $configured) -or $inEffect -or ($nowMs -lt $script:previewUntil)
    $want = $opacity
    if ($hover) { $want = 1.0 }
    if ($forceShow) { $want = 1.0 }
    if (-not $script:shown) {
      if ($want -gt 0.01) {
        $null = $form.Handle
        [void][DockNative]::ShowWindow($form.Handle, 4)
        $script:shown = $true
        $script:curOpacity = 0.0
        $form.Opacity = 0.0
      }
    }
    if ($script:shown) {
      if ($script:curOpacity -lt $want) { $script:curOpacity = [Math]::Min($want, $script:curOpacity + 0.22) }
      elseif ($script:curOpacity -gt $want) { $script:curOpacity = [Math]::Max($want, $script:curOpacity - 0.12) }
      if ([Math]::Abs($script:curOpacity - $want) -lt 0.01) { $script:curOpacity = $want }
      if ([Math]::Abs($form.Opacity - $script:curOpacity) -gt 0.004) { $form.Opacity = $script:curOpacity }
      if ($want -le 0.01 -and $script:curOpacity -le 0.01) {
        # Fully transparent and not hovered: hide so the invisible icon does not block clicks underneath.
        [void][DockNative]::ShowWindow($form.Handle, 0)
        $script:shown = $false
      }
    }

    if ($inEffect) {
      if ($script:vortexForStart -ne $script:effectStart) {
        $script:vortexForStart = $script:effectStart
        # Follow mode anchors on the pointer; fixed mode anchors the suction
        # on the fixed dock icon. Restore always anchors on the pointer/icon
        # that was clicked.
        $half = [int]($script:vortexSize / 2)
        if ($posMode -eq 'fixed' -and $configured -and $script:effectKind -ne 'restored') {
          $vcx = [int]($x + $size / 2)
          $vcy = [int]($y + $size / 2)
        } else {
          $vcx = [int]$cur[0]
          $vcy = [int]$cur[1]
        }
        $script:vortexCenterX = $vcx
        $script:vortexCenterY = $vcy
        $script:vortexNextDraw = 0
        $vortex.Location = New-Object System.Drawing.Point(($vcx - $half), ($vcy - $half))
        [void][DockNative]::ShowWindow($vortex.Handle, 4)
        $script:vortexShown = $true
      }
      if ($nowMs -ge $script:vortexNextDraw) {
        $script:vortexNextDraw = $nowMs + 16
        $fade = 1.0
        if ($zoneHold) {
          $half = [int]($script:vortexSize / 2)
          if ($posMode -eq 'fixed' -and $configured) {
            $vcx = [int]($x + $size / 2)
            $vcy = [int]($y + $size / 2)
          } else {
            $vcx = [int]$cur[0]
            $vcy = [int]$cur[1]
          }
          $script:vortexCenterX = $vcx
          $script:vortexCenterY = $vcy
          $vx = $vcx - $half
          $vy = $vcy - $half
          if ($vortex.Left -ne $vx -or $vortex.Top -ne $vy) {
            $vortex.Location = New-Object System.Drawing.Point($vx, $vy)
          }
          $spinElapsed = [Math]::Max(0, $nowMs - $script:effectStart)
          # Keep the original 1.3 s spin speed: 2.2 turns per 1300 ms, at a constant rate.
          $spinPhase = $spinElapsed / 1300.0
          Draw-VortexFrame $phase $spinPhase
          $fade = [Math]::Min(1.0, $spinElapsed / 140.0)
        } else {
          Draw-VortexFrame $phase
          if ($phase -lt 0.12) { $fade = $phase / 0.12 }
          elseif ($phase -gt 0.78) { $fade = [Math]::Max(0.0, (1.0 - $phase) / 0.22) }
        }
        $vortex.Opacity = [double](0.72 * $fade)
        $vortex.Invalidate()
        [DockNative]::BringTopmost($vortex.Handle)
      }
    } elseif ($script:vortexShown) {
      [void][DockNative]::ShowWindow($vortex.Handle, 0)
      $script:vortexShown = $false
    }

    if ($zoneHold -and $script:toastUntil -lt $nowMs + 500) {
      $script:toastUntil = $nowMs + 500
    }
    if ($nowMs -lt $script:toastUntil) {
      $tw = $toast.Width
      $th = $toast.Height
      $tx = $area.Left + [int](($area.Width - $tw) / 2)
      $ty = $area.Top + 80
      if ($toast.Left -ne $tx -or $toast.Top -ne $ty) { $toast.Location = New-Object System.Drawing.Point($tx, $ty) }
      if (-not $script:toastShown) {
        $null = $toast.Handle
        [void][DockNative]::ShowWindow($toast.Handle, 4)
        $script:toastShown = $true
        $toast.Opacity = 1.0
      }
      $remain = $script:toastUntil - $nowMs
      $alpha = 1.0
      if ($remain -lt 350) { $alpha = [Math]::Max(0.04, $remain / 350.0) }
      if ([Math]::Abs($toast.Opacity - $alpha) -gt 0.01) { $toast.Opacity = $alpha }
    } elseif ($script:toastShown) {
      [void][DockNative]::ShowWindow($toast.Handle, 0)
      $script:toastShown = $false
    }

    $script:docked = $active
    if ($active -and $nowMs - $script:lastHideAt -gt 500 -and -not ($inEffect -and ($script:effectKind -eq 'docked' -or $script:effectKind -eq 'zone') -and $phase -lt 0.62)) {
      Hide-PetWindows
      $script:lastHideAt = $nowMs
      $script:wasActive = $true
    } elseif ((-not $active) -and $script:wasActive) {
      if (-not ($inEffect -and $script:effectKind -eq 'restored' -and $phase -lt 0.5)) {
        Restore-PetWindows
        Invoke-PetRestoreAnim
        $script:wasActive = $false
      }
    }
    Start-Sleep -Milliseconds $IntervalMs
  }
} finally {
  Restore-PetWindows
  try { if ($toast.Handle -ne [IntPtr]::Zero) { [void][DockNative]::ShowWindow($toast.Handle, 0) } } catch {}
  try { $toast.Close(); $toast.Dispose() } catch {}
  try { $toastLabel.Dispose() } catch {}
  try { if ($vortex.Handle -ne [IntPtr]::Zero) { [void][DockNative]::ShowWindow($vortex.Handle, 0) } } catch {}
  try { $vortex.Close(); $vortex.Dispose() } catch {}
  try { if ($script:vortexBmp) { $script:vortexBmp.Dispose() } } catch {}
  try { if ($form.Handle -ne [IntPtr]::Zero) { [void][DockNative]::ShowWindow($form.Handle, 0) } } catch {}
  try { $form.Close(); $form.Dispose() } catch {}
  try { if ($script:bmp) { $script:bmp.Dispose() } } catch {}
  Write-Output 'DOCK exit'
}
