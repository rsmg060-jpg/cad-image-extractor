param(
  [string]$DestinationRoot = "",
  [string]$PackageName = ""
)

$ErrorActionPreference = "Stop"

$root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")
$desktop = if ($DestinationRoot.Trim()) {
  [System.IO.Path]::GetFullPath($DestinationRoot)
} else {
  [Environment]::GetFolderPath("Desktop")
}
$name = if ($PackageName.Trim()) {
  $PackageName
} else {
  "cad-image-extractor-source-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
}
$dest = Join-Path $desktop $name

$excludedDirs = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
@("node_modules", "dist", "out", ".scratch", "coverage", ".git") | ForEach-Object { [void]$excludedDirs.Add($_) }
$excludedFiles = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
@("*.tgz", "*.log") | ForEach-Object { [void]$excludedFiles.Add($_) }

New-Item -ItemType Directory -Force -Path $dest | Out-Null

Get-ChildItem -LiteralPath $root -Recurse -Force -File | ForEach-Object {
  $relative = [System.IO.Path]::GetRelativePath($root, $_.FullName)
  $parts = $relative -split '[\\/]'
  foreach ($part in $parts) {
    if ($excludedDirs.Contains($part)) {
      return
    }
  }
  foreach ($pattern in $excludedFiles) {
    if ($_.Name -like $pattern) {
      return
    }
  }

  $target = Join-Path $dest $relative
  $targetDir = Split-Path -Parent $target
  New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
  Copy-Item -LiteralPath $_.FullName -Destination $target -Force
}

Write-Output "Copied source: $dest"
