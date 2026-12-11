param([int]$Enable = 0)
$ErrorActionPreference = 'Stop'
$key = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
try {
  if ($Enable -eq 1) {
    Set-ItemProperty -Path $key -Name ConsentPromptBehaviorAdmin -Value 0 -Type DWord
    Set-ItemProperty -Path $key -Name PromptOnSecureDesktop -Value 0 -Type DWord
  } else {
    Set-ItemProperty -Path $key -Name ConsentPromptBehaviorAdmin -Value 2 -Type DWord
    Set-ItemProperty -Path $key -Name PromptOnSecureDesktop -Value 1 -Type DWord
  }
  $v = Get-ItemProperty -Path $key
  "UAC_OK`t" + $v.ConsentPromptBehaviorAdmin + "`t" + $v.PromptOnSecureDesktop
} catch {
  "UAC_FAIL`t" + $_.Exception.Message
}