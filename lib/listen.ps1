param(
  [string]$Culture = 'zh-CN',
  [string]$Keyword = ''
)
$ErrorActionPreference = 'Stop'

function Write-Line([string]$line) {
  [Console]::Out.WriteLine($line)
}

Add-Type -AssemblyName System.Speech

# Single instance: only one listener may own the microphone.
$script:listenMutex = $null
try {
  $script:listenMutex = New-Object System.Threading.Mutex($false, 'Global\DshPetListenerV1')
  if (-not $script:listenMutex.WaitOne(0)) { exit 0 }
} catch { }

$engine = $null
try {
  $ci = [System.Globalization.CultureInfo]::GetCultureInfo($Culture)
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($ci)
} catch {
  try {
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
  } catch {
    Write-Line ('LISTEN_ERR ' + $_.Exception.Message)
    exit 1
  }
}

try {
  $dictation = New-Object System.Speech.Recognition.DictationGrammar
  $engine.LoadGrammar($dictation)
} catch {
  Write-Line ('LISTEN_ERR grammar: ' + $_.Exception.Message)
  exit 1
}

$engine.add_SpeechRecognized({
  param($sender, $args)
  try {
    $text = $args.Result.Text
    if ($text) { [Console]::Out.WriteLine("HEARD`t" + $text) }
  } catch { }
})
$engine.add_RecognizeCompleted({
  param($sender, $args)
  [Console]::Out.WriteLine('LISTEN_DONE')
})

try {
  $engine.SetInputToDefaultAudioDevice()
} catch {
  Write-Line ('LISTEN_ERR mic: ' + $_.Exception.Message)
  exit 1
}

try {
  $engine.InitialSilenceTimeout = [TimeSpan]::FromSeconds(3)
  $engine.BabbleTimeout = [TimeSpan]::FromSeconds(2)
  $engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(650)
  $engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(900)
} catch { }

Write-Line 'LISTEN_READY'
$engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)

while ($true) {
  Start-Sleep -Milliseconds 400
}
