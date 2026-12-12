param(
  [Parameter(Mandatory = $true)][int]$Hwnd,
  [int]$MaxChars = 200,
  [switch]$Words
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [System.Text.Encoding]::UTF8

function Emit-Text([string]$text) {
  $clean = [regex]::Replace($text, '[\r\n\t]+', ' ')
  $clean = [regex]::Replace($clean, '(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])', '')
  $clean = [regex]::Replace($clean, '\s{2,}', ' ').Trim()
  if ($clean.Length -gt $MaxChars) { $clean = $clean.Substring(0, $MaxChars) }
  Write-Output ("OCR_TEXT`t" + $clean)
}

try {
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Runtime.WindowsRuntime

  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OcrW32
{
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
}
'@
  [OcrW32]::SetProcessDPIAware() | Out-Null

  $h = [IntPtr]$Hwnd
  if (-not [OcrW32]::IsWindowVisible($h)) { Emit-Text ''; exit 0 }
  $r = New-Object OcrW32+RECT
  [OcrW32]::GetWindowRect($h, [ref]$r) | Out-Null
  $w = $r.Right - $r.Left
  $hh = $r.Bottom - $r.Top
  if ($w -lt 20 -or $hh -lt 20 -or $w -gt 8000 -or $hh -gt 5000) { Emit-Text ''; exit 0 }

  $bmp = New-Object System.Drawing.Bitmap $w, $hh
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $g.GetHdc()
  [void][OcrW32]::PrintWindow($h, $hdc, 2)
  $g.ReleaseHdc($hdc)
  $g.Dispose()
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-pet-ocr-" + [Guid]::NewGuid().ToString('N') + ".png")
  $bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()

  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Storage.FileAccessMode, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]

  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
  function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
  }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($tmp)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue; Emit-Text ''; exit 0 }
  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  if ($Words) {
    foreach ($line in $result.Lines) {
      foreach ($word in $line.Words) {
        $b = $word.BoundingRect
        Write-Output ("OCR_WORD`t" + [int]$b.X + "`t" + [int]$b.Y + "`t" + [int]$b.Width + "`t" + [int]$b.Height + "`t" + $word.Text)
      }
    }
  } else {
    Emit-Text ([string]$result.Text)
  }
} catch {
  Emit-Text ''
  exit 0
}
