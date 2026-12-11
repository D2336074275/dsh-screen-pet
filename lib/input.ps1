param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('windows', 'pos', 'tap', 'mouse', 'move', 'wheel', 'type', 'key', 'clicktext', 'focus', 'fg', 'hit', 'controls', 'idle', 'mediakey', 'invoke')]
  [string]$Action,
  [int]$X = 0,
  [int]$Y = 0,
  [string]$Text = '',
  [string]$Keys = '',
  [string]$Window = '',
  [ValidateSet('left', 'right', 'middle')]
  [string]$Button = 'left',
  [int]$Clicks = 1,
  [int]$Amount = 3,
  [switch]$Allow,
  [switch]$All,
  [int64]$Handle = 0
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [System.Text.Encoding]::UTF8
if (-not $Allow) {
  [Console]::Error.WriteLine('touch-disabled: this script only runs through the dsh-screen-pet tool.')
  exit 3
}

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class W32
{
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("kernel32.dll")] public static extern uint GetTickCount();
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);

    public delegate bool EnumProc(IntPtr h, IntPtr l);

    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit, Size = 40)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KEYBDINPUT ki; }

    public const uint KEYEVENTF_KEYUP = 2;
    public const uint KEYEVENTF_UNICODE = 4;

    static void SendChar(char c, bool up)
    {
        INPUT input = new INPUT();
        input.type = 1;
        input.ki.wVk = 0;
        input.ki.wScan = c;
        input.ki.dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0);
        SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void KeyDown(ushort vk) { SendVk(vk, false); }
    public static void KeyUp(ushort vk) { SendVk(vk, true); }

    static void SendVk(ushort vk, bool up)
    {
        INPUT input = new INPUT();
        input.type = 1;
        input.ki.wVk = vk;
        input.ki.dwFlags = up ? KEYEVENTF_KEYUP : 0;
        SendInput(1, new INPUT[] { input }, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void TypeText(string text)
    {
        foreach (char c in text)
        {
            if (c == '\n') { SendVk(0x0D, false); SendVk(0x0D, true); continue; }
            if (c == '\r') continue;
            SendChar(c, false);
            SendChar(c, true);
        }
    }

    public static void ClickAt(int x, int y, int button, int clicks)
    {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(60);
        uint down = button == 2 ? 0x0008u : (button == 3 ? 0x0020u : 0x0002u);
        uint up = button == 2 ? 0x0010u : (button == 3 ? 0x0040u : 0x0004u);
        for (int i = 0; i < Math.Max(1, clicks); i++)
        {
            mouse_event(down, 0, 0, 0, UIntPtr.Zero);
            System.Threading.Thread.Sleep(30);
            mouse_event(up, 0, 0, 0, UIntPtr.Zero);
            if (i + 1 < clicks) System.Threading.Thread.Sleep(100);
        }
    }

    public static void MoveTo(int x, int y) { SetCursorPos(x, y); }

    public static void WheelAt(int x, int y, int notches)
    {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(40);
        for (int i = 0; i < Math.Abs(notches); i++) mouse_event(0x0800, 0, 0, (uint)(notches > 0 ? 120 : -120), UIntPtr.Zero);
    }

    public static uint IdleMs()
    {
        LASTINPUTINFO li = new LASTINPUTINFO();
        li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref li)) return 0;
        return GetTickCount() - li.dwTime;
    }

    public static string[] ListWindows()
    {
        List<string> lines = new List<string>();
        IntPtr fg = GetForegroundWindow();
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            StringBuilder sb = new StringBuilder(1024);
            GetWindowText(h, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (title.Length == 0) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            if (r.Right - r.Left < 40 || r.Bottom - r.Top < 20) return true;
            int pid;
            GetWindowThreadProcessId(h, out pid);
            string proc = "?";
            try { proc = Process.GetProcessById(pid).ProcessName; } catch { }
            lines.Add(string.Format("{0}\t{1}\t{2}\t{3}\t{4}\t{5}\t{6}\t{7}\t{8}", h.ToInt64(), pid, proc, r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top, (h == fg ? "FG" : "-"), title));
            return true;
        }, IntPtr.Zero);
        return lines.ToArray();
    }

    public static long FindWindow(string substring)
    {
        long found = 0;
        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            StringBuilder sb = new StringBuilder(1024);
            GetWindowText(h, sb, sb.Capacity);
            if (sb.ToString().IndexOf(substring, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                found = h.ToInt64();
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    public static string ProcName(int pid)
    {
        try { return Process.GetProcessById(pid).ProcessName; } catch { return "?"; }
    }

    public static string FgInfo()
    {
        IntPtr h = GetForegroundWindow();
        StringBuilder t = new StringBuilder(1024);
        GetWindowText(h, t, t.Capacity);
        StringBuilder c = new StringBuilder(256);
        GetClassName(h, c, c.Capacity);
        int pid;
        GetWindowThreadProcessId(h, out pid);
        RECT r;
        GetWindowRect(h, out r);
        string title = t.ToString().Replace('\t', ' ').Replace('\n', ' ').Replace('\r', ' ');
        return string.Format("{0}\t{1}\t{2}\t{3}\t{4}\t{5}\t{6}\t{7}\t{8}", h.ToInt64(), pid, ProcName(pid), c.ToString(), r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top, title);
    }

    public static string HitInfo(int x, int y)
    {
        POINT p;
        p.X = x;
        p.Y = y;
        IntPtr h = WindowFromPoint(p);
        StringBuilder t = new StringBuilder(1024);
        GetWindowText(h, t, t.Capacity);
        StringBuilder c = new StringBuilder(256);
        GetClassName(h, c, c.Capacity);
        int pid;
        GetWindowThreadProcessId(h, out pid);
        RECT r;
        GetWindowRect(h, out r);
        string title = t.ToString().Replace('\t', ' ').Replace('\n', ' ').Replace('\r', ' ');
        return string.Format("{0}\t{1}\t{2}\t{3}\t{4}\t{5}\t{6}\t{7}\t{8}", h.ToInt64(), pid, ProcName(pid), c.ToString(), r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top, title);
    }

    public static bool FocusWindow(long handle)
    {
        IntPtr h = new IntPtr(handle);
        ShowWindow(h, 9);
        System.Threading.Thread.Sleep(80);
        IntPtr fg = GetForegroundWindow();
        uint pid;
        uint fgThread = GetWindowThreadProcessId(fg, out pid);
        uint thisThread = GetCurrentThreadId();
        bool ok = false;
        if (fgThread != 0 && fgThread != thisThread && AttachThreadInput(thisThread, fgThread, true)) {
            ok = BringWindowToTop(h) & SetForegroundWindow(h);
            AttachThreadInput(thisThread, fgThread, false);
        } else {
            ok = BringWindowToTop(h) & SetForegroundWindow(h);
        }
        return ok;
    }
}
'@

[W32]::SetProcessDPIAware() | Out-Null

function Resolve-Vk([string]$name) {
  $n = $name.Trim().ToLowerInvariant()
  $map = @{
    'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'windows' = 0x5B;
    'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B; 'space' = 0x20;
    'backspace' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'home' = 0x24; 'end' = 0x23;
    'pageup' = 0x21; 'pagedown' = 0x22; 'left' = 0x25; 'up' = 0x26; 'right' = 0x27; 'down' = 0x28;
    'capslock' = 0x14; 'printscreen' = 0x2C; 'prtscn' = 0x2C
  }
  if ($map.ContainsKey($n)) { return [int]$map[$n] }
  if ($n -match '^f([1-9]|1[0-2])$') { return [int](0x70 + [int]$Matches[1] - 1) }
  if ($n.Length -eq 1) {
    $c = $n[0]
    if ([char]::IsLetterOrDigit($c)) { return [int][char]::ToUpperInvariant($c) }
    switch ($c) {
      '-' { return 0xBD }
      '=' { return 0xBB }
      ',' { return 0xBC }
      '.' { return 0xBE }
      '/' { return 0xBF }
      ';' { return 0xBA }
      "'" { return 0xDE }
      '[' { return 0xDB }
      ']' { return 0xDD }
      '\' { return 0xDC }
      '`' { return 0xC0 }
    }
  }
  throw "unknown-key: $name"
}

try {
  switch ($Action) {
    'windows' {
      $lines = [W32]::ListWindows()
      if ($lines.Count -eq 0) { 'NO_WINDOWS' } else { $lines | ForEach-Object { $_ } }
    }
    'pos' {
      $p = New-Object W32+POINT
      [W32]::GetCursorPos([ref]$p) | Out-Null
      $v = [System.Windows.Forms.SystemInformation]::VirtualScreen
      "CURSOR`t$($p.X)`t$($p.Y)"
      "VIRTUAL`t$($v.X)`t$($v.Y)`t$($v.Width)`t$($v.Height)"
    }
    'idle' {
      "IDLE`t$([W32]::IdleMs())"
    }
    'mediakey' {
      if (-not $Keys) { throw 'keys-required' }
      $mediaMap = @{ 'playpause' = 0xB3; 'play' = 0xB3; 'pause' = 0xB3; 'next' = 0xB0; 'prev' = 0xB1; 'previous' = 0xB1; 'stop' = 0xB2 }
      $vk = $mediaMap[$Keys.ToLowerInvariant()]
      if (-not $vk) { throw "unknown-mediakey: $Keys" }
      [W32]::KeyDown([uint16]$vk)
      Start-Sleep -Milliseconds 60
      [W32]::KeyUp([uint16]$vk)
      "MEDIAKEY`t$Keys"
    }
    'focus' {
      if (-not $Window) { throw 'window-required' }
      $h = [W32]::FindWindow($Window)
      if ($h -eq 0) { throw "window-not-found: $Window" }
      [void][W32]::FocusWindow($h)
      "FOCUSED`t$h`t$Window"
    }
    'fg' {
      "FG`t$([W32]::FgInfo())"
    }
    'hit' {
      "HIT`t$([W32]::HitInfo($X, $Y))"
    }
    'controls' {
      if ($All) {
        $n = 0
        $wins = [W32]::ListWindows()
        foreach ($line in $wins) {
          if ($n -ge 150) { break }
          $f = $line -split "`t"
          if ($f.Length -lt 9) { continue }
          $h = [int64]$f[0]
          $proc = $f[2]
          $title = ($f[8..($f.Length - 1)] -join ' ')
          $t = ($title -replace "[`t`r`n]", ' ').Trim()
          try {
            $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)
            if ($null -eq $root) { continue }
            $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
            $els = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
            for ($i = 0; $i -lt $els.Count -and $n -lt 150; $i++) {
              try {
                $e = $els.Item($i)
                if ($e.Current.IsOffscreen -or -not $e.Current.IsEnabled) { continue }
                $r = $e.Current.BoundingRectangle
                if ($r.Width -lt 12 -or $r.Height -lt 10) { continue }
                $name = ($e.Current.Name -replace "[`t`r`n]", ' ').Trim()
                if (-not $name) { continue }
                "CTRL2`t$h`t$([int]$r.X)`t$([int]$r.Y)`t$([int]$r.Width)`t$([int]$r.Height)`tTrue`t$proc`t$t`t$name"
                $n++
              } catch { }
            }
          } catch { }
        }
        if ($n -eq 0) { 'NO_CONTROLS' }
        break
      }
      $fg = [W32]::GetForegroundWindow()
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($fg)
      $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
      $els = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      $n = 0
      for ($i = 0; $i -lt $els.Count -and $n -lt 200; $i++) {
        try {
          $e = $els.Item($i)
          if ($e.Current.IsOffscreen) { continue }
          $r = $e.Current.BoundingRectangle
          if ($r.Width -lt 8 -or $r.Height -lt 8) { continue }
          $name = ($e.Current.Name -replace "[`t`r`n]", " ").Trim()
          if (-not $name) { continue }
          "CTRL`t$([int]$r.X)`t$([int]$r.Y)`t$([int]$r.Width)`t$([int]$r.Height)`t$($e.Current.IsEnabled)`t$name"
          $n++
        } catch { }
      }
      if ($n -eq 0) { 'NO_CONTROLS' }
    }
    'move' {
      [void][W32]::MoveTo($X, $Y)
      "MOVED`t$X`t$Y"
    }
    'tap' {
      if ($Window) {
        $h = [W32]::FindWindow($Window)
        if ($h -eq 0) { throw "window-not-found: $Window" }
        [void][W32]::FocusWindow($h)
        Start-Sleep -Milliseconds 250
      }
      $btn = 1
      if ($Button -eq 'right') { $btn = 2 } elseif ($Button -eq 'middle') { $btn = 3 }
      [W32]::ClickAt($X, $Y, $btn, $Clicks)
      "TAPPED`t$X`t$Y`t$Button`t$Clicks"
    }
    'mouse' {
      $btn = 1
      if ($Button -eq 'right') { $btn = 2 } elseif ($Button -eq 'middle') { $btn = 3 }
      $p0 = New-Object W32+POINT
      [void][W32]::GetCursorPos([ref]$p0)
      $dx = $X - $p0.X; $dy = $Y - $p0.Y
      $dist = [Math]::Sqrt($dx * $dx + $dy * $dy)
      $steps = [Math]::Max(6, [Math]::Min(50, [int]($dist / 60)))
      for ($i = 1; $i -le $steps; $i++) {
        [void][W32]::MoveTo([int]($p0.X + $dx * $i / $steps), [int]($p0.Y + $dy * $i / $steps))
        Start-Sleep -Milliseconds 10
      }
      [W32]::ClickAt($X, $Y, $btn, $Clicks)
      "MOUSED`t$X`t$Y"
    }
    'wheel' {
      if ($Amount -eq 0) { $Amount = 3 }
      if ($X -eq 0 -and $Y -eq 0) {
        $p = New-Object W32+POINT
        [W32]::GetCursorPos([ref]$p) | Out-Null
        $X = $p.X
        $Y = $p.Y
      }
      [W32]::WheelAt($X, $Y, $Amount)
      "SCROLLED`t$X`t$Y`t$Amount"
    }
    'type' {
      if (-not $Text) { throw 'text-required' }
      if ($Window) {
        $h = [W32]::FindWindow($Window)
        if ($h -eq 0) { throw "window-not-found: $Window" }
        [void][W32]::FocusWindow($h)
        Start-Sleep -Milliseconds 250
      }
      [W32]::TypeText($Text)
      "TYPED`t$($Text.Length)"
    }
    'key' {
      if (-not $Keys) { throw 'keys-required' }
      $parts = @($Keys -split '\+' | Where-Object { $_.Trim() -ne '' })
      if ($parts.Count -eq 0) { throw 'keys-required' }
      $vks = @($parts | ForEach-Object { Resolve-Vk $_ })
      foreach ($vk in $vks) { [W32]::KeyDown([uint16]$vk); Start-Sleep -Milliseconds 40 }
      for ($i = $vks.Count - 1; $i -ge 0; $i--) { [W32]::KeyUp([uint16]$vks[$i]); Start-Sleep -Milliseconds 40 }
      "KEYED`t$Keys"
    }
    'clicktext' {
      if (-not $Text) { throw 'text-required' }
      if ($Window) {
        $h = [W32]::FindWindow($Window)
        if ($h -eq 0) { throw "window-not-found: $Window" }
        [void][W32]::FocusWindow($h)
        Start-Sleep -Milliseconds 300
        $scope = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$h)
      } else {
        $fg = [W32]::GetForegroundWindow()
        $scope = [System.Windows.Automation.AutomationElement]::FromHandle($fg)
      }
      $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $Text)
      $matches = $scope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $nameCond)
      $candidates = @()
      if ($matches.Count -gt 0) {
        for ($i = 0; $i -lt $matches.Count; $i++) { $candidates += $matches.Item($i) }
      } else {
        $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
        $buttons = $scope.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
        for ($i = 0; $i -lt $buttons.Count; $i++) {
          $b = $buttons.Item($i)
          try {
            if ($b.Current.Name -and $b.Current.Name.Contains($Text)) { $candidates += $b }
          } catch { }
        }
      }
      if ($candidates.Count -eq 0) { throw "text-not-found: $Text" }
      $target = $null
      foreach ($el in $candidates) {
        try {
          $rect = $el.Current.BoundingRectangle
          if ($rect.Width -le 0 -or $rect.Height -le 0) { continue }
          $target = $el
          if ($el.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and -not $el.Current.IsOffscreen) { break }
        } catch { }
      }
      if ($null -eq $target) { throw "text-not-clickable: $Text" }
      $invoked = $false
      try {
        $pattern = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $pattern.Invoke()
        $invoked = $true
      } catch {
        $r = $target.Current.BoundingRectangle
        [W32]::ClickAt([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2), 1, 1)
      }
      if ($invoked) { "CLICKED_TEXT`t$Text`tinvoke" } else { "CLICKED_TEXT`t$Text`tpoint" }
    }
    'invoke' {
      if ($Handle -eq 0 -or -not $Text) { throw 'handle-and-text-required' }
      $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Handle)
      if ($null -eq $root) { throw 'window-gone' }
      $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $Text)
      $matches = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $nameCond)
      $target = $null
      for ($i = 0; $i -lt $matches.Count; $i++) {
        try {
          $m = $matches.Item($i)
          if (-not $m.Current.IsEnabled) { continue }
          $target = $m
          break
        } catch { }
      }
      if ($null -eq $target) {
        $btnCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
        $buttons = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
        for ($i = 0; $i -lt $buttons.Count; $i++) {
          try {
            $b = $buttons.Item($i)
            if ($b.Current.IsEnabled -and $b.Current.Name -and $b.Current.Name.Contains($Text)) { $target = $b; break }
          } catch { }
        }
      }
      if ($null -eq $target) { throw "text-not-found: $Text" }
      try {
        $pattern = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        $pattern.Invoke()
        "INVOKED`t$Text`tinvoke"
      } catch {
        $r = $target.Current.BoundingRectangle
        [W32]::ClickAt([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2), 1, 1)
        "INVOKED`t$Text`tpoint"
      }
    }
    default { throw "unknown-action: $Action" }
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 2
}
