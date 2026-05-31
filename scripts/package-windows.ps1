param(
  [string]$OutputDir = "",
  [string]$SmokeInput = "",
  [switch]$SkipSmokeTest
)

$ErrorActionPreference = "Stop"

$root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")
$dist = if ($OutputDir.Trim()) {
  [System.IO.Path]::GetFullPath($OutputDir)
} else {
  Join-Path $root "dist"
}
$distFull = [System.IO.Path]::GetFullPath($dist)
$rootFull = [System.IO.Path]::GetFullPath($root)
if (-not $distFull.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "OutputDir must stay inside tool root: $distFull"
}

$exePath = Join-Path $distFull "cad-image-extractor.exe"
$pdbPath = Join-Path $distFull "cad-image-extractor.pdb"
$appDir = Join-Path $distFull "app"
$runtimeDir = Join-Path $distFull "runtime"
$nodeDest = Join-Path $runtimeDir "node.exe"
$scriptDest = Join-Path $appDir "bin\cad-image-extractor.js"
$launcherSrc = Join-Path $root "launcher\cad-image-extractor-launcher.rs"

Set-Location -LiteralPath $root

if (Test-Path -LiteralPath $distFull) {
  Remove-Item -LiteralPath $distFull -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $appDir, $runtimeDir | Out-Null

rustc $launcherSrc -O -o $exePath
if ($LASTEXITCODE -ne 0) {
  throw "rustc failed with exit code $LASTEXITCODE"
}
Remove-Item -LiteralPath $pdbPath -Force -ErrorAction SilentlyContinue

$nodePath = (Get-Command node -ErrorAction Stop).Source
Copy-Item -LiteralPath $nodePath -Destination $nodeDest -Force

foreach ($dir in @("bin", "src")) {
  Copy-Item -LiteralPath (Join-Path $root $dir) -Destination (Join-Path $appDir $dir) -Recurse -Force
}
foreach ($file in @("package.json", "package-lock.json", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md")) {
  Copy-Item -LiteralPath (Join-Path $root $file) -Destination (Join-Path $appDir $file) -Force
}

Push-Location -LiteralPath $appDir
try {
  npm ci --omit=dev --ignore-scripts
  if ($LASTEXITCODE -ne 0) {
    throw "npm ci --omit=dev failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

if (-not (Test-Path -LiteralPath $exePath)) {
  throw "Expected launcher output was not created: $exePath"
}
if (-not (Test-Path -LiteralPath $nodeDest)) {
  throw "Expected runtime\node.exe was not copied: $nodeDest"
}
if (-not (Test-Path -LiteralPath $scriptDest)) {
  throw "Expected app\bin\cad-image-extractor.js was not copied: $scriptDest"
}

$expectedVersion = (Get-Content -LiteralPath (Join-Path $root "package.json") -Raw | ConvertFrom-Json).version
$versionText = (& $exePath --version 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) {
  throw "cad-image-extractor.exe --version failed: $versionText"
}
if ($versionText -notmatch "^cad-image-extractor\s+$([regex]::Escape($expectedVersion))$") {
  throw "Unexpected version output: $versionText"
}

if (-not $SkipSmokeTest) {
  $sample = $SmokeInput
  if (-not $sample.Trim()) {
    $defaultSample = "E:\家具图纸库\图片CAD\茶几003.dwg"
    if (Test-Path -LiteralPath $defaultSample) {
      $sample = $defaultSample
    }
  }

  if ($sample.Trim() -and (Test-Path -LiteralPath $sample)) {
    $smokeOut = Join-Path ([System.IO.Path]::GetTempPath()) "cad-image-extractor-exe-smoke"
    Remove-Item -LiteralPath $smokeOut -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $smokeOut | Out-Null
    $manifest = Join-Path $smokeOut "manifest.json"
    & $exePath extract --input $sample --out $smokeOut --manifest $manifest --valid-only
    if ($LASTEXITCODE -ne 0) {
      throw "cad-image-extractor.exe smoke extract failed with exit code $LASTEXITCODE"
    }
    if (-not (Test-Path -LiteralPath $manifest)) {
      throw "Smoke test did not create manifest: $manifest"
    }
    $smokeManifest = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
    if (@($smokeManifest.outputs).Count -lt 1) {
      $failures = Join-Path $smokeOut "failures.json"
      $failureText = if (Test-Path -LiteralPath $failures) { Get-Content -LiteralPath $failures -Raw } else { "<missing failures.json>" }
      throw "Smoke test created no extracted images. Failures: $failureText"
    }
  }
}

Write-Output "Built: $exePath"
Write-Output "Runtime: $nodeDest"
Write-Output "App: $appDir"
