param(
  [string]$SignalPath = (Join-Path $env:USERPROFILE '.dsh\dsh-screen-pet\dock-drag.json'),
  [int]$ParentPid = 0,
  [string]$PidFile = '',
  [int]$Port = 0
)
# Native drag mover for dsh-pet's Electron helper.
# Detects a left-button drag on the pet window natively (no renderer round trip)
# and moves the window directly with SetWindowPos.
Add-Type @"
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class PetNativeDragMoverV3
{
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int v);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);

    public struct RECT { public int L, T, R, B; }
    public struct POINT { public int X, Y; }

    static bool ParentAlive(int parentPid)
    {
        if (parentPid <= 0) return true;
        try { using (var p = Process.GetProcessById(parentPid)) return !p.HasExited; }
        catch { return false; }
    }

    static bool IsPetWindow(IntPtr h)
    {
        if (h == IntPtr.Zero) return false;
        IntPtr root = GetAncestor(h, 2); // GA_ROOT
        if (root == IntPtr.Zero) root = h;
        if (!IsWindowVisible(root)) return false;
        var sb = new StringBuilder(256);
        GetWindowText(root, sb, 256);
        return sb.ToString().IndexOf("dsh-pet", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    static void WriteSignal(string path, bool active, int x, int y)
    {
        if (string.IsNullOrEmpty(path)) return;
        try
        {
            long at = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
            string json = "{\"active\":" + (active ? "true" : "false") + ",\"x\":" + x + ",\"y\":" + y + ",\"at\":" + at + "}";
            File.WriteAllText(path, json, new UTF8Encoding(false));
        }
        catch {}
    }

    static void SendSwingAsync(int port)
    {
        if (port <= 0) return;
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/dsh-screen-pet/swing");
            req.Method = "POST";
            req.Proxy = null;
            req.Timeout = 1200;
            req.ContentLength = 0;
            req.BeginGetResponse((ar) => {
                try { req.EndGetResponse(ar).Close(); } catch {}
            }, null);
        }
        catch {}
    }

    public static void Run(int parentPid, string signalPath, int port)
    {
        SetProcessDPIAware();
        timeBeginPeriod(1);
        var sw = Stopwatch.StartNew();
        bool wasDown = false;
        bool armed = false;
        bool activeWritten = false;
        IntPtr hwnd = IntPtr.Zero;
        int offX = 0, offY = 0, downX = 0, downY = 0;
        int lastX = int.MinValue, lastY = int.MinValue;
        int speedX = 0, speedY = 0;
        long speedAt = 0;
        long lastSwingAt = 0;
        while (true)
        {
            if (sw.ElapsedMilliseconds > 1000)
            {
                sw.Restart();
                if (!ParentAlive(parentPid))
                {
                    if (activeWritten) WriteSignal(signalPath, false, 0, 0);
                    break;
                }
            }
            bool down = (GetAsyncKeyState(1) & 0x8000) != 0;
            if (!down)
            {
                if (activeWritten) { WriteSignal(signalPath, false, 0, 0); activeWritten = false; }
                wasDown = false;
                armed = false;
                hwnd = IntPtr.Zero;
                lastX = int.MinValue;
                lastY = int.MinValue;
                speedAt = 0;
                Thread.Sleep(1);
                continue;
            }
            POINT cp;
            if (!GetCursorPos(out cp)) { Thread.Sleep(1); continue; }
            if (!wasDown)
            {
                wasDown = true;
                armed = false;
                hwnd = IntPtr.Zero;
                IntPtr under = WindowFromPoint(cp);
                if (!IsPetWindow(under)) { Thread.Sleep(1); continue; }
                IntPtr root = GetAncestor(under, 2);
                if (root == IntPtr.Zero) root = under;
                RECT r;
                if (!GetWindowRect(root, out r)) { Thread.Sleep(1); continue; }
                hwnd = root;
                offX = r.L - cp.X;
                offY = r.T - cp.Y;
                downX = cp.X;
                downY = cp.Y;
                armed = true;
                lastX = int.MinValue;
                lastY = int.MinValue;
                speedX = cp.X;
                speedY = cp.Y;
                speedAt = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
                continue;
            }
            if (!armed || hwnd == IntPtr.Zero) { Thread.Sleep(1); continue; }
            if (Math.Abs(cp.X - downX) <= 5 && Math.Abs(cp.Y - downY) <= 5)
            {
                Thread.Sleep(1);
                continue;
            }
            if (cp.X != lastX || cp.Y != lastY)
            {
                if (!activeWritten)
                {
                    activeWritten = true;
                    WriteSignal(signalPath, true, cp.X, cp.Y);
                }
                SetWindowPos(hwnd, IntPtr.Zero, cp.X + offX, cp.Y + offY, 0, 0, 0x0001 | 0x0004 | 0x0010);
                long nowMs = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
                if (lastX == int.MinValue)
                {
                    speedX = cp.X;
                    speedY = cp.Y;
                    speedAt = nowMs;
                }
                else if (speedAt > 0 && nowMs - speedAt >= 50)
                {
                    double dt = Math.Max(0.001, (nowMs - speedAt) / 1000.0);
                    double dist = Math.Sqrt(Math.Pow(cp.X - speedX, 2) + Math.Pow(cp.Y - speedY, 2));
                    if (dist / dt > 750 && nowMs - lastSwingAt > 2400)
                    {
                        lastSwingAt = nowMs;
                        ThreadPool.QueueUserWorkItem((state) => SendSwingAsync(port));
                    }
                    speedX = cp.X;
                    speedY = cp.Y;
                    speedAt = nowMs;
                }
                lastX = cp.X;
                lastY = cp.Y;
            }
            Thread.Sleep(1);
        }
    }
}
"@
if ($PidFile) {
  try { Set-Content -LiteralPath $PidFile -Value $PID -Encoding ASCII -Force } catch {}
}
[PetNativeDragMoverV3]::Run($ParentPid, $SignalPath, $Port)
if ($PidFile) {
  try {
    $current = Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue
    if ($current -eq "$PID") { Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue }
  } catch {}
}
