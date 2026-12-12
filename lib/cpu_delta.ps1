param(
  [string]$Name = 'KuGou',
  [int]$Ms = 1200
)
$p = Get-Process -Name $Name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) {
  $p = Get-Process -Name $Name -ErrorAction SilentlyContinue | Sort-Object TotalProcessorTime -Descending | Select-Object -First 1
}
if (-not $p) { Write-Output 'NO_PROC'; exit 0 }
$a = $p.TotalProcessorTime.TotalMilliseconds
Start-Sleep -Milliseconds $Ms
$p.Refresh()
$b = $p.TotalProcessorTime.TotalMilliseconds
Write-Output ([math]::Round($b - $a, 1))
