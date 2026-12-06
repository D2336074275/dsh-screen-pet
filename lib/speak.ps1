param(
    [Parameter(Mandatory = $true)][string]$Text,
    [string]$OutFile = '',
    [int]$Rate = 0,
    [int]$Volume = 100
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$zh = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -like 'zh-*' } | Select-Object -First 1
if ($zh) { $s.SelectVoice($zh.VoiceInfo.Name) }
$s.Rate = $Rate
$s.Volume = $Volume
if ($OutFile) {
    $s.SetOutputToWaveFile($OutFile)
    $s.Speak($Text)
    $s.SetOutputToNull()
} else {
    $s.Speak($Text)
}
$s.Dispose()
Write-Output 'SPOKEN'
