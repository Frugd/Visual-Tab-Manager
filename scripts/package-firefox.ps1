[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$sourceDir = Join-Path $repoRoot 'src'
$manifest = Get-Content -LiteralPath (Join-Path $sourceDir 'manifest.json') -Raw | ConvertFrom-Json
if ($manifest.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid release version in src/manifest.json' }

$distDir = (New-Item -ItemType Directory -Force -Path (Join-Path $repoRoot 'dist')).FullName
$outputPath = Join-Path $distDir "visual-tab-manager-$($manifest.version).zip"
$tempPath = Join-Path $distDir ([guid]::NewGuid().ToString('N') + '.zip')

$files = @('manifest.json', 'background.js', 'icon-16.svg', 'icon-32.svg', 'icon-48.svg', 'icon-128.svg')
foreach ($directory in @('content', 'manager', 'manager2', 'popup', 'shared')) {
  $files += Get-ChildItem -LiteralPath (Join-Path $sourceDir $directory) -File |
    Where-Object Extension -In '.js', '.css', '.html', '.svg' |
    ForEach-Object { "$directory/$($_.Name)" }
}

try {
  $zip = [IO.Compression.ZipFile]::Open($tempPath, [IO.Compression.ZipArchiveMode]::Create)
  try {
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $repoRoot 'LICENSE'), 'LICENSE')
    foreach ($relativePath in ($files | Sort-Object)) {
      $filePath = Join-Path $sourceDir $relativePath
      [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $filePath, $relativePath)
    }
  } finally {
    $zip.Dispose()
  }
  [IO.File]::Move($tempPath, $outputPath, $true)
} finally {
  if ([IO.File]::Exists($tempPath)) { [IO.File]::Delete($tempPath) }
}

Write-Output $outputPath
