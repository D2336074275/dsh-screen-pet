param([int]$Enable = 0)
$script = Join-Path $PSScriptRoot 'uac_auto.ps1'
$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script, '-Enable', "$Enable")
"EXIT`t" + $p.ExitCode
