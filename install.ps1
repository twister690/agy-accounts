$ErrorActionPreference = 'Stop'

$RepoOwner = 'twister690'
$RepoName = 'agy-accounts'
$ZipUrl = "https://github.com/$RepoOwner/$RepoName/archive/refs/heads/main.zip"
$PluginDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-accounts'

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-accounts-install-" + [Guid]::NewGuid().ToString('N'))
$zipPath = Join-Path $tmpRoot 'repo.zip'
$extractDir = Join-Path $tmpRoot 'extract'

try {
  New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null
  Write-Host "Downloading $ZipUrl ..."
  Invoke-WebRequest -Uri $ZipUrl -OutFile $zipPath -UseBasicParsing

  Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
  $sourceRoot = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1 -ExpandProperty FullName
  if (-not $sourceRoot) {
    throw 'Extracted archive is empty.'
  }

  New-Item -ItemType Directory -Path $PluginDir -Force | Out-Null
  foreach ($item in @('plugin.json', 'assets', 'core', 'sidecars', 'ui', 'README.md', 'LICENSE')) {
    $srcItem = Join-Path $sourceRoot $item
    if (Test-Path $srcItem) {
      Copy-Item -Path $srcItem -Destination $PluginDir -Recurse -Force
    }
  }

  Write-Host ''
  Write-Host "Installed agy-accounts to: $PluginDir" -ForegroundColor Green
  Write-Host 'Next steps:'
  Write-Host '  1. Enable "AGY Accounts" in Antigravity Plugins.'
  Write-Host '  2. Open the right-hand AGY Accounts pane and click the one-click enable button for the bottom-left dock card.'
} finally {
  if (Test-Path $tmpRoot) {
    Remove-Item -Path $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
