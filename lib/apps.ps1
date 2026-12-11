param([string]$OutFile = '')
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [System.Text.Encoding]::UTF8

# List launchable desktop apps: Start Menu shortcuts + registry uninstall entries.
$apps = New-Object System.Collections.ArrayList
$seen = New-Object System.Collections.Generic.HashSet[string]

function Add-App([string]$name, [string]$path, [string]$source) {
  if (-not $name) { return }
  $n = $name.Trim()
  if ($n.Length -lt 2) { return }
  $key = $n.ToLowerInvariant()
  if (-not $seen.Add($key)) { return }
  [void]$apps.Add([pscustomobject]@{ name = $n; path = $path; source = $source })
}

$sh = New-Object -ComObject WScript.Shell
$dirs = @()
$dirs += (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs')
$dirs += (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
foreach ($d in $dirs) {
  if (-not (Test-Path -LiteralPath $d)) { continue }
  Get-ChildItem -LiteralPath $d -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      $sc = $sh.CreateShortcut($_.FullName)
      $t = [string]$sc.TargetPath
      if ($t -and $t.ToLowerInvariant().EndsWith('.exe') -and (Test-Path -LiteralPath $t)) {
        Add-App $_.BaseName $t 'start-menu'
      }
    } catch { }
  }
}

$roots = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
foreach ($root in $roots) {
  try {
    Get-ItemProperty -Path $root -ErrorAction SilentlyContinue | ForEach-Object {
      if (-not $_.DisplayName) { return }
      if ($_.SystemComponent -eq 1) { return }
      if ($_.ParentKeyName) { return }
      if ($_.ReleaseType) { return }
      $p = ''
      if ($_.InstallLocation) { $p = [string]$_.InstallLocation }
      if (-not $p -and $_.DisplayIcon) { $p = ([string]$_.DisplayIcon).Split(',')[0].Trim('"') }
      Add-App ([string]$_.DisplayName) $p 'registry'
    }
  } catch { }
}

# UWP / Microsoft Store apps: Get-StartApps exposes AppID launchable via shell:AppsFolder.
try {
  Get-StartApps | ForEach-Object {
    $n = [string]$_.Name
    $id = [string]$_.AppID
    if (-not $n -or -not $id) { return }
    if ($n -match '卸载|uninstall') { return }
    Add-App $n ('uwp:' + $id) 'uwp'
  }
} catch { }

$json = $apps | ConvertTo-Json -Depth 3
if ($OutFile) {
  $dir = Split-Path -Parent $OutFile
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $enc = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($OutFile, $json, $enc)
} else {
  $json
}
