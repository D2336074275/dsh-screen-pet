param(
  [string]$Culture = 'zh-CN',
  [string]$WavFile = ''
)
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [System.Text.Encoding]::UTF8

$ErrorActionPreference = 'Stop'

function Write-Line([string]$line) {
  [Console]::Out.WriteLine($line)
}

Add-Type -AssemblyName System.Speech

$ci = [System.Globalization.CultureInfo]::GetCultureInfo($Culture)
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($ci)
$engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))

$choices = New-Object System.Speech.Recognition.Choices
foreach ($w in @('大肥鱼', '大肥鱼儿', '大飞鱼', '大菲鱼', '小鱼', '小鱼儿', '小余', '小雨', '小于', '晓宇', '大黄鱼', '小鱼小鱼')) { [void]$choices.Add($w) }
$gb = New-Object System.Speech.Recognition.GrammarBuilder
$gb.Culture = $ci
$gb.Append($choices)
$wake = New-Object System.Speech.Recognition.Grammar($gb)
$wake.Name = 'wake'
$wake.Priority = 1
$engine.LoadGrammar($wake)

try { $engine.UpdateRecognizerSetting('CFGConfidenceRejectionThreshold', 0) } catch { }

$script:stopping = $false
$engine.add_SpeechDetected({
  param($sender, $args)
  try { [Console]::Out.WriteLine('DETECTED') } catch { }
})
$engine.add_SpeechRecognized({
  param($sender, $args)
  try {
    $text = $args.Result.Text
    if ($text) { [Console]::Out.WriteLine("HEARD`t" + $text) }
  } catch { }
})
$engine.add_RecognizeCompleted({
  param($sender, $args)
  try {
    if ($args.Error) { [Console]::Out.WriteLine('REC_ERROR ' + $args.Error.Message) }
    if (-not $script:stopping) {
      Start-Sleep -Milliseconds 150
      $engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
    }
  } catch { [Console]::Out.WriteLine('REC_RESTART_ERR ' + $_.Exception.Message) }
})

if ($WavFile) {
  try {
    $engine.SetInputToWaveFile($WavFile)
    for ($i = 0; $i -lt 4; $i++) {
      $res = $engine.Recognize()
      if ($res) { Write-Line ("HEARD`t" + $res.Text + "`tconf=" + [Math]::Round($res.Confidence, 3)) } else { Write-Line 'WAV_NONE'; break }
    }
  } catch {
    Write-Line ('WAV_ERR ' + $_.Exception.Message)
  }
  exit 0
}

try {
  $engine.SetInputToDefaultAudioDevice()
} catch {
  Write-Line ('LISTEN_ERR mic: ' + $_.Exception.Message)
  exit 1
}

try {
  $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(10)
  $engine.BabbleTimeout = [TimeSpan]::FromSeconds(2)
  $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(650)
  $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(900)
} catch { }

Write-Line 'LISTEN_READY'
$engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)

while ($true) {
  Start-Sleep -Milliseconds 400
}
