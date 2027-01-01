param(
  [int]$ParentPid = 0,
  [string]$PidFile = '',
  [string]$ReloadFile = '',
  [string]$LogFile = '',
  [int]$IntervalMs = 2000,
  [int]$Threshold = 400
)

Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Drawing;

public static class PetWatchdogNative {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);

  public struct RECT { public int L, T, R, B; }

  public static IntPtr FindVisiblePet(out RECT r) {
    SetProcessDPIAware();
    IntPtr found = IntPtr.Zero;
    RECT rr = new RECT();
    r = rr;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      if (sb.ToString().IndexOf("dsh-pet", StringComparison.OrdinalIgnoreCase) >= 0) {
        found = h;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    if (found != IntPtr.Zero) GetWindowRect(found, out r);
    return found;
  }

  public static bool LeftButtonDown() {
    return (GetAsyncKeyState(1) & 0x8000) != 0;
  }

  public static int CountInk(Bitmap bmp, int x0, int y0, int x1, int y1, int step) {
    int ink = 0;
    for (int y = y0; y < y1; y += step) {
      for (int x = x0; x < x1; x += step) {
        Color c = bmp.GetPixel(x, y);
        if (Math.Max(c.R, Math.Max(c.G, c.B)) > 40) ink++;
      }
    }
    return ink;
  }
}
"@

function Write-WatchLog([string]$text) {
  try {
    if (-not $LogFile) { return }
    $dir = Split-Path -Parent $LogFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $line = ([DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')) + ' ' + $text + "`r`n"
    [System.IO.File]::AppendAllText($LogFile, $line, (New-Object System.Text.UTF8Encoding($false)))
  } catch {}
}

if ($PidFile) {
  try { [System.IO.File]::WriteAllText($PidFile, [string]$PID, (New-Object System.Text.UTF8Encoding($false))) } catch {}
}
[void][PetWatchdogNative]::SetProcessDPIAware()
Write-WatchLog ("watchdog start pid=" + $PID + " parent=" + $ParentPid)

$lowCount = 0
$lastReloadMs = 0
while ($true) {
  if ($ParentPid -gt 0) {
    try { $null = Get-Process -Id $ParentPid -ErrorAction Stop }
    catch { break }
  }
  $skip = $false
  try { if ([PetWatchdogNative]::LeftButtonDown()) { $skip = $true } } catch {}
  if (-not $skip -and $ReloadFile) {
    try {
      $dragFile = Join-Path (Split-Path -Parent $ReloadFile) 'dock-drag.json'
      if (Test-Path -LiteralPath $dragFile) {
        $drag = Get-Content -LiteralPath $dragFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($drag.active) { $skip = $true }
      }
    } catch {}
  }
  if ($skip) {
    $lowCount = 0
    Start-Sleep -Milliseconds $IntervalMs
    continue
  }
  $r = New-Object PetWatchdogNative+RECT
  $hwnd = [PetWatchdogNative]::FindVisiblePet([ref]$r)
  if ($hwnd -ne [IntPtr]::Zero) {
    $w = $r.R - $r.L
    $h = $r.B - $r.T
    if ($w -gt 100 -and $h -gt 100) {
      $bmp = $null
      $g = $null
      $ok = $false
      $ink = -1
      try {
        $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.Clear([System.Drawing.Color]::Black)
        $hdc = $g.GetHdc()
        try { $ok = [PetWatchdogNative]::PrintWindow($hwnd, $hdc, 2) } finally { $g.ReleaseHdc($hdc) }
        $x0 = [int]($w * 0.35)
        $x1 = [int]($w * 0.65)
        $y0 = [int]($h * 0.47)
        $y1 = [int]($h * 0.74)
        $ink = [PetWatchdogNative]::CountInk($bmp, $x0, $y0, $x1, $y1, 4)
      } catch {
        $ink = -1
      } finally {
        if ($g) { $g.Dispose() }
        if ($bmp) { $bmp.Dispose() }
      }
      if ($ok -and $ink -ge 0 -and $ink -lt $Threshold) {
        $lowCount++
      } else {
        $lowCount = 0
      }
      $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      if ($lowCount -ge 2 -and ($nowMs - $lastReloadMs) -gt 10000) {
        try {
          if ($ReloadFile) {
            $dir = Split-Path -Parent $ReloadFile
            if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
            $id = $nowMs
            [System.IO.File]::WriteAllText($ReloadFile, ('{"id":' + $id + '}'), (New-Object System.Text.UTF8Encoding($false)))
            Write-WatchLog ("missing pet content ink=" + $ink + " window=" + $r.L + "," + $r.T + "," + $w + "," + $h + " -> reload id=" + $id)
          }
        } catch {}
        $lastReloadMs = $nowMs
        $lowCount = 0
        Start-Sleep -Milliseconds 5000
        continue
      }
    }
  }
  Start-Sleep -Milliseconds $IntervalMs
}
try { if ($PidFile) { Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue } } catch {}
