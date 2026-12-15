param([int]$IntervalMs = 2000, [int]$ParentPid = 0)
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

# Detects screen sharing / remote control. Prints one line per poll:
#   GUARD {"active":true,"reasons":["..."]}
# Kept running as a child process by index.js (guard watch).

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class GuardWin {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public static List<string> ShortTitles() {
    var list = new List<string>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      int len = GetWindowTextLength(h);
      if (len <= 0 || len > 200) return true;
      var sb = new StringBuilder(len + 2);
      GetWindowText(h, sb, sb.Capacity);
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      if ((r.Bottom - r.Top) > 160) return true;
      list.Add(sb.ToString());
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static bool RemoteSession() { return GetSystemMetrics(0x1000) != 0; }
}
'@

function FromB64([string]$s) { return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }

$Phrases = @(
  'is sharing your screen', 'is sharing a window', 'is sharing this tab', 'is sharing a tab', 'sharing control bar',
  'sharing screen', 'screen sharing', 'screen is being shared',
  (FromB64 '5q2j5Zyo5YWx5Lqr5bGP5bmV'),  # 正在共享屏幕
  (FromB64 '5bGP5bmV5q2j5Zyo5YWx5Lqr'),  # 屏幕正在共享
  (FromB64 '5q2j5Zyo5YWx5Lqr5L2g55qE5bGP5bmV'),  # 正在共享你的屏幕
  (FromB64 '5YWx5Lqr5Lit'),  # 共享中
  (FromB64 '5q2j5Zyo5YiG5Lqr5bGP5bmV'),  # 正在分享屏幕
  (FromB64 '5q2j5Zyo5YWx5Lqr'),
  (FromB64 '5YWx5Lqr5bGP5bmV5Lit'),
  (FromB64 '5bGP5bmV5YWx5Lqr5Lit'),
  (FromB64 '5q2j5Zyo5YiG5Lqr5bGP5bmV'),
  (FromB64 '5bGP5bmV5YiG5Lqr5Lit'),
  (FromB64 '5q2j5Zyo5oqV5bGP'),
  (FromB64 '7ZmU66m07J2EIOqzteycoA=='),
  (FromB64 '7LC97J2EIOqzteycoA=='),
  (FromB64 '7YOt7J2EIOqzteycoA=='),
  (FromB64 '55S76Z2i44KS5YWx5pyJ'),
  (FromB64 '44Km44Kj44Oz44OJ44Km44KS5YWx5pyJ'),
  (FromB64 '44K/44OW44KS5YWx5pyJ'),
  (FromB64 '6IGK5aSp')
)
$ChatPhrase = FromB64 '6IGK5aSp'

function Get-LiveCapture() {
  $stores = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\graphicsCaptureProgrammatic',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\graphicsCaptureWithoutBorder'
  )
  $boot = [DateTime]::Now.AddMilliseconds(-[Environment]::TickCount64)
  foreach ($store in $stores) {
    if (-not (Test-Path $store)) { continue }
    $children = @(Get-ChildItem -Path $store -ErrorAction SilentlyContinue)
    foreach ($child in $children) {
      if ($child.PSChildName -eq 'NonPackaged') {
        $progs = @(Get-ChildItem -Path $child.PSPath -ErrorAction SilentlyContinue)
        foreach ($prog in $progs) {
          $k = Get-Item -LiteralPath $prog.PSPath -ErrorAction SilentlyContinue
          if (-not $k) { continue }
          $start = $k.GetValue('LastUsedTimeStart')
          $stop = $k.GetValue('LastUsedTimeStop')
          if ($null -eq $start -or $null -eq $stop) { continue }
          try { $startNum = [int64]$start; $stopNum = [int64]$stop } catch { continue }
          if ($startNum -le 0 -or $stopNum -ne 0) { continue }
          $path = ($prog.PSChildName -replace '#', '\')
          $leaf = Split-Path -Path $path -Leaf
          if (-not $leaf) { continue }
          $cands = @(Get-CimInstance Win32_Process -Filter ("Name='" + ($leaf -replace "'", "''") + "'") -ErrorAction SilentlyContinue)
          $startDt = [DateTime]::MinValue
          try { $startDt = [DateTime]::FromFileTime($startNum) } catch { continue }
          foreach ($p in $cands) {
            $exe = [string]$p.ExecutablePath
            if ($exe -and ($exe.ToLowerInvariant() -eq $path.ToLowerInvariant()) -and $p.CreationDate -and ($p.CreationDate -le $startDt)) {
              return 'capture-session'
            }
          }
        }
      } else {
        $k = Get-Item -LiteralPath $child.PSPath -ErrorAction SilentlyContinue
        if (-not $k) { continue }
        $start = $k.GetValue('LastUsedTimeStart')
        $stop = $k.GetValue('LastUsedTimeStop')
        if ($null -eq $start -or $null -eq $stop) { continue }
        try { $startNum = [int64]$start; $stopNum = [int64]$stop } catch { continue }
        if ($startNum -gt 0 -and $stopNum -eq 0) {
          try {
            if ([DateTime]::FromFileTime($startNum) -gt $boot) { return 'capture-session' }
          } catch {}
        }
      }
    }
  }
  return $null
}

function Get-GuardReasons() {
  $reasons = New-Object System.Collections.ArrayList
  try {
    if ([GuardWin]::RemoteSession()) { [void]$reasons.Add('rdp') }
  } catch {}

  try {
    foreach ($title in [GuardWin]::ShortTitles()) {
      $low = ([string]$title).ToLowerInvariant()
      if (-not $low) { continue }
      foreach ($ph in $Phrases) {
        if ($low.Contains($ph.ToLowerInvariant())) { [void]$reasons.Add('share-bar'); break }
      }
      if ($reasons.Contains('share-bar')) { break }
    }
  } catch {}

  $monitored = @('cpthost', 'todesk', 'awesun', 'sunloginclient', 'gameviewerserver', 'asklink', 'rcclient', 'quickassist', 'msra')
  $running = @{}
  foreach ($n in $monitored) { if (Get-Process -Name $n -ErrorAction SilentlyContinue) { $running[$n] = $true } }
  if ($running.ContainsKey('cpthost')) { [void]$reasons.Add('cpthost') }
  if ($running.ContainsKey('quickassist') -or $running.ContainsKey('msra')) { [void]$reasons.Add('remote-assist') }

  $cap = Get-LiveCapture
  if ($cap) { [void]$reasons.Add($cap) }

  $needCim = $false
  foreach ($n in @('todesk', 'awesun', 'sunloginclient', 'gameviewerserver', 'asklink', 'rcclient')) {
    if ($running.ContainsKey($n)) { $needCim = $true; break }
  }
  if ($needCim) {
    $procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    foreach ($p in $procs) {
      $n = ([string]$p.Name).ToLowerInvariant()
      $cmd = [string]$p.CommandLine
      if ($n -eq 'todesk.exe' -and $cmd -match '--localPort=' -and $cmd -match '--isVideoSession=true') {
        [void]$reasons.Add('remote-todesk')
      }
      if ($n -eq 'awesun.exe' -and ($cmd -match '--mod=desktopagent' -or $cmd -match '--mod=dragserver')) {
        [void]$reasons.Add('remote-awesun')
      }
      if ($n -eq 'sunloginclient.exe') { [void]$reasons.Add('remote-sunlogin') }
    }
  }

  if ($running.ContainsKey('gameviewerserver') -or $running.ContainsKey('asklink')) {
    $netstat = @(& netstat.exe -ano 2>$null)
    if ($running.ContainsKey('gameviewerserver')) {
      $pids = @(Get-Process -Name 'gameviewerserver' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
      foreach ($procId in $pids) {
        $est = 0
        foreach ($line in $netstat) {
          if ($line -match '^\s*TCP\s+\S+\s+\S+\s+ESTABLISHED\s+(\d+)\s*$') {
            if ([int]$Matches[1] -eq $procId) { $est++ }
          }
        }
        if ($est -ge 5) { [void]$reasons.Add('remote-gameviewer'); break }
      }
    }
    if ($running.ContainsKey('asklink')) {
      $pids = @(Get-Process -Name 'asklink' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
      foreach ($procId in $pids) {
        $udp = 0
        foreach ($line in $netstat) {
          if ($line -match '^\s*UDP\s+\S+\s+\S+\s+(\d+)\s*$') {
            if ([int]$Matches[1] -eq $procId) { $udp++ }
          }
        }
        if ($udp -gt 1) { [void]$reasons.Add('remote-asklink'); break }
      }
    }
  }

  if ($running.ContainsKey('rcclient')) {
    try {
      foreach ($w in @(Get-Process -Name 'rcclient' -ErrorAction SilentlyContinue)) {
        if ($w.MainWindowTitle -and ([string]$w.MainWindowTitle).Contains($ChatPhrase)) { [void]$reasons.Add('remote-rcclient'); break }
      }
    } catch {}
  }

  return @($reasons | Select-Object -Unique)
}

while ($true) {
  if ($ParentPid -gt 0 -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { break }
  try {
    $list = @(Get-GuardReasons)
    $obj = [ordered]@{ active = ($list.Count -gt 0); reasons = @($list) }
    $json = ConvertTo-Json -InputObject $obj -Compress -Depth 4
    [Console]::Out.WriteLine('GUARD ' + $json)
    [Console]::Out.Flush()
  } catch {
    [Console]::Out.WriteLine('GUARD {"active":false,"reasons":[]}')
    [Console]::Out.Flush()
  }
  Start-Sleep -Milliseconds $IntervalMs
}
