param(
  [int]$Port = 0,
  [int]$ParentPid = 0,
  [int]$IntervalMs = 120,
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
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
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

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.ShowInTaskbar = $false
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(255, 77, 107, 254)
$form.Cursor = [System.Windows.Forms.Cursors]::Hand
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

$script:bmp = $null
$script:iconSig = ''
$script:lastSize = 0
$script:shown = $false
$script:docked = $false

function Get-IconFile {
  try {
    $files = @(Get-ChildItem -LiteralPath $script:TouchDir -Filter 'dock-icon.*' -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -match '^\.(png|jpe?g|gif|bmp|webp)$' })
    if ($files.Count -gt 0) { return ($files | Sort-Object LastWriteTime -Descending | Select-Object -First 1) }
  } catch {}
  return $null
}

function Build-Icon([int]$size) {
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
  $old = $script:bmp
  $script:bmp = $bmp
  if ($old) { try { $old.Dispose() } catch {} }
  $form.BackgroundImage = $bmp
  $form.BackgroundImageLayout = [System.Windows.Forms.ImageLayout]::Stretch
  $path2 = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path2.AddEllipse(0, 0, $size - 1, $size - 1)
  $region = New-Object System.Drawing.Region($path2)
  $form.Region = $region
  $path2.Dispose()
}

$script:lastHideAt = 0
$script:wasActive = $false
$script:pressActive = $false
$script:pressOnPet = $false
$script:dragActive = $false
$script:pressX = 0
$script:pressY = 0
try {
  while ($true) {
    [System.Windows.Forms.Application]::DoEvents()
    if ($ParentPid -gt 0) {
      $parent = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
      if (-not $parent) { break }
    }
    $s = Read-Settings
    if ($null -eq $s) { Start-Sleep -Milliseconds $IntervalMs; continue }
    $enabled = Test-Truthy $s.dockEnabled $false
    if (-not $enabled) { break }
    $active = Test-Truthy $s.dockActive $false
    $configured = Test-Truthy $s.dockConfigured $false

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

    $iconFile = Get-IconFile
    $sig = ''
    if ($iconFile) { $sig = $iconFile.FullName + '|' + $iconFile.LastWriteTimeUtc.Ticks }
    if ($size -ne $script:lastSize -or $sig -ne $script:iconSig) {
      Build-Icon $size
      $script:lastSize = $size
      $script:iconSig = $sig
    }

    $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $cur = [DockNative]::Cursor()
    $leftDown = (([int][DockNative]::GetAsyncKeyState(1)) -band 0x8000) -ne 0
    if ($leftDown -and -not $script:pressActive) {
      $script:pressActive = $true
      $script:pressOnPet = [DockNative]::CursorOnPet($cur[0], $cur[1])
      $script:pressX = $cur[0]
      $script:pressY = $cur[1]
      $script:dragActive = $false
    } elseif ($leftDown -and $script:pressActive -and -not $script:dragActive -and $script:pressOnPet) {
      $mdx = $cur[0] - $script:pressX
      $mdy = $cur[1] - $script:pressY
      if ([Math]::Abs($mdx) + [Math]::Abs($mdy) -gt 8) { $script:dragActive = $true }
    } elseif (-not $leftDown) {
      $script:pressActive = $false
      $script:pressOnPet = $false
      $script:dragActive = $false
    }

    $useEdge = $edge
    $useOffset = $offset
    if ($script:dragActive) {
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

    if ($form.Width -ne $size -or $form.Height -ne $size) {
      $form.Bounds = New-Object System.Drawing.Rectangle($x, $y, $size, $size)
    } elseif ($form.Left -ne $x -or $form.Top -ne $y) {
      $form.Location = New-Object System.Drawing.Point($x, $y)
    }
    $hover = ($cur[0] -ge $x -and $cur[0] -lt ($x + $size) -and $cur[1] -ge $y -and $cur[1] -lt ($y + $size))
    $forceShow = $script:dragActive -or (-not $configured)
    $want = $opacity
    if ($hover) { $want = 1.0 }
    if ($forceShow) { $want = 1.0 }
    if ($forceShow -or $hover -or $opacity -gt 0.01) {
      if (-not $script:shown) {
        $null = $form.Handle
        [void][DockNative]::ShowWindow($form.Handle, 4)
        $script:shown = $true
      }
      if ([Math]::Abs($form.Opacity - $want) -gt 0.01) { $form.Opacity = $want }
    } elseif ($script:shown) {
      # Fully transparent and not hovered: hide so the invisible icon does not block clicks underneath.
      [void][DockNative]::ShowWindow($form.Handle, 0)
      $script:shown = $false
    }
    $script:docked = $active
    $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($active -and $nowMs - $script:lastHideAt -gt 500) {
      Hide-PetWindows
      $script:lastHideAt = $nowMs
      $script:wasActive = $true
    } elseif ((-not $active) -and $script:wasActive) {
      Restore-PetWindows
      $script:wasActive = $false
    }
    Start-Sleep -Milliseconds $IntervalMs
  }
} finally {
  Restore-PetWindows
  try { if ($form.Handle -ne [IntPtr]::Zero) { [void][DockNative]::ShowWindow($form.Handle, 0) } } catch {}
  try { $form.Close(); $form.Dispose() } catch {}
  try { if ($script:bmp) { $script:bmp.Dispose() } } catch {}
  Write-Output 'DOCK exit'
}
