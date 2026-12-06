param([string]$Profile = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop'))
$ErrorActionPreference = 'Stop'
$logDir = Join-Path $env:USERPROFILE '.dsh\dsh-screen-pet'
if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir 'pet-install.log'
function Log([string]$m) {
  try { "$(Get-Date -Format o) $m" | Out-File -FilePath $log -Append -Encoding utf8 } catch {}
}

Log "start profile=$Profile"
$pkgPath = Join-Path $Profile 'package.json'
if (-not (Test-Path -LiteralPath $pkgPath)) { Log 'no package.json, abort'; exit 1 }
$bak = "$pkgPath.bak-pet-$(Get-Date -Format yyyyMMddHHmmss)"
Copy-Item -LiteralPath $pkgPath -Destination $bak -Force
Log "backup $bak"

$npm = 'C:\Program Files\nodejs\npm.cmd'
if (-not (Test-Path -LiteralPath $npm)) { $npm = 'npm.cmd' }
Log "install dsh-pet@latest via $npm"
try {
  & $npm install dsh-pet@latest --prefix $Profile --no-audit --no-fund *>&1 | Out-File -FilePath $log -Append -Encoding utf8
} catch {
  Log "npm failed: $($_.Exception.Message)"
  exit 1
}

$node = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path -LiteralPath $node)) { $node = 'node.exe' }
$js = @'
const fs = require('fs');
const p = process.argv[1];
const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
const b = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];
if (!b.includes('dsh-pet')) b.push('dsh-pet');
pkg.dsh.profile.bundles = b;
fs.writeFileSync(p, JSON.stringify(pkg, null, 2));
console.log('bundles=' + b.join(','));
'@
$tmp = Join-Path $env:TEMP ("dsh-pet-bundle-" + [guid]::NewGuid().ToString('N') + '.cjs')
Set-Content -LiteralPath $tmp -Value $js -Encoding utf8
try {
  & $node $tmp $pkgPath *>&1 | Out-File -FilePath $log -Append -Encoding utf8
} catch {
  Log "bundle edit failed: $($_.Exception.Message)"
}
Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
Log 'done (restart DSH to load dsh-pet)'
