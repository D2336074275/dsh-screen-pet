param(
  [Parameter(Mandatory = $true)][string]$Text,
  [ValidateSet('edge', 'sapi')][string]$Engine = 'edge',
  [string]$Voice = 'zh-CN-XiaoxuanNeural',
  [double]$Volume = 0.9,
  [string]$OutFile = ''
)
$ErrorActionPreference = 'Stop'

function Write-Line([string]$line) {
  [Console]::Out.WriteLine($line)
}

function Invoke-EdgeSpeak {
  param([string]$text)
  $ports = @(56580, 57653, 57553)
  $audioUrl = $null
  foreach ($port in $ports) {
    for ($attempt = 1; $attempt -le 2; $attempt++) {
      try {
        $body = @{ text = $text; voice = $Voice } | ConvertTo-Json -Compress
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
        $resp = Invoke-RestMethod -Uri ("http://127.0.0.1:$port/dsh-tts-api/speak") -Method Post -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 30
        if ($resp -and $resp.url) {
          $candidate = "http://127.0.0.1:$port" + [string]$resp.url
          $tmp = Join-Path $env:TEMP ("dsh_pet_voice_" + [guid]::NewGuid().ToString('N') + ".mp3")
          Invoke-WebRequest -Uri $candidate -OutFile $tmp -TimeoutSec 40 | Out-Null
          if ((Get-Item $tmp).Length -gt 2000) {
            $audioUrl = $tmp
            break
          }
          Remove-Item $tmp -Force -ErrorAction SilentlyContinue
        }
      } catch { }
      Start-Sleep -Milliseconds 600
    }
    if ($audioUrl) { break }
  }
  if (-not $audioUrl) { return $false }
  Add-Type -AssemblyName PresentationCore
  $player = New-Object System.Windows.Media.MediaPlayer
  $player.Volume = [Math]::Min(1.0, [Math]::Max(0.0, $Volume))
  $player.Open([Uri]$audioUrl)
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 100
    if ($player.NaturalDuration.HasTimeSpan) { break }
  }
  $player.Play()
  if ($player.NaturalDuration.HasTimeSpan) {
    $ms = [int]$player.NaturalDuration.TimeSpan.TotalMilliseconds
    Start-Sleep -Milliseconds ($ms + 500)
  } else {
    Start-Sleep -Seconds 4
  }
  $player.Close()
  Remove-Item $audioUrl -Force -ErrorAction SilentlyContinue
  return $true
}

function Invoke-SapiSpeak {
  param([string]$text)
  Add-Type -AssemblyName System.Speech
  $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try {
    $zh = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like 'zh-*' } | Select-Object -First 1
    if ($zh) { $s.SelectVoice($zh.VoiceInfo.Name) }
  } catch { }
  $s.Volume = [int]([Math]::Min(100, [Math]::Max(0, $Volume * 100)))
  if ($OutFile -ne '') { $s.SetOutputToWaveFile($OutFile) }
  $s.Speak($text)
  $s.Dispose()
}

if ($Engine -eq 'edge') {
  if (Invoke-EdgeSpeak $Text) {
    Write-Line 'SPOKEN_EDGE'
    exit 0
  }
  Write-Line 'SPOKEN_FAIL'
  exit 2
}

Invoke-SapiSpeak $Text
Write-Line 'SPOKEN_SAPI'
exit 0
