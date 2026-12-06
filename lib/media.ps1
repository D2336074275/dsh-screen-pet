$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

function Clean([string]$s) {
  if (-not $s) { return '' }
  return ($s -replace "[\r\n\t]+", ' ').Trim()
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
  $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]

  function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
  }

  $mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  $sessions = @($mgr.GetSessions())
  if ($sessions.Count -eq 0) {
    [Console]::Out.WriteLine('MEDIA_NONE')
  } else {
    foreach ($s in $sessions) {
      try {
        $pb = $s.GetPlaybackInfo()
        $status = [string]$pb.PlaybackStatus
        $appId = Clean ([string]$s.SourceAppUserModelId)
        $info = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
        $title = Clean ([string]$info.Title)
        $artist = Clean ([string]$info.Artist)
        [Console]::Out.WriteLine("MEDIA`t$status`t$appId`t$title`t$artist")
      } catch { }
    }
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 2
}
