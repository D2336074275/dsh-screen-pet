param(
  [Parameter(Mandatory = $true)][string]$Out,
  [ValidateSet('all', 'primary', 'window')][string]$Target = 'all',
  [int]$MaxWidth = 0
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ScreenNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@

[ScreenNative]::SetProcessDPIAware() | Out-Null
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$bounds = $null

if ($Target -eq 'primary') {
  $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
}
elseif ($Target -eq 'window') {
  $h = [ScreenNative]::GetForegroundWindow()
  $r = [ScreenNative+RECT]::new()
  if ([ScreenNative]::GetWindowRect($h, [ref]$r)) {
    $w = $r.Right - $r.Left
    $hh = $r.Bottom - $r.Top
    if ($w -gt 0 -and $hh -gt 0) {
      $bounds = [System.Drawing.Rectangle]::new($r.Left, $r.Top, $w, $hh)
    }
  }
  if ($null -eq $bounds) {
    $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $Target = 'primary'
  }
}
else {
  $bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
}

$bmp = [System.Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
try {
  $g.CopyFromScreen($bounds.X, $bounds.Y, 0, 0, $bounds.Size)
}
finally {
  $g.Dispose()
}

$finalBmp = $bmp
$finalW = $bmp.Width
$finalH = $bmp.Height

if ($MaxWidth -gt 0 -and $bmp.Width -gt $MaxWidth) {
  $ratio = $MaxWidth / [double]$bmp.Width
  $finalW = [int][Math]::Round($bmp.Width * $ratio)
  $finalH = [int][Math]::Round($bmp.Height * $ratio)
  $scaled = [System.Drawing.Bitmap]::new($finalW, $finalH)
  $sg = [System.Drawing.Graphics]::FromImage($scaled)
  try {
    $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $sg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $sg.DrawImage($bmp, 0, 0, $finalW, $finalH)
  }
  finally {
    $sg.Dispose()
  }
  $finalBmp = $scaled
}

try {
  $finalBmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
}
finally {
  if ($null -ne $finalBmp -and -not [object]::ReferenceEquals($finalBmp, $bmp)) { $finalBmp.Dispose() }
  $bmp.Dispose()
}

"$finalW x $finalH"
