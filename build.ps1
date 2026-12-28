# Builds the plugin from src\ into dist\:
#   dist\com.niqzen.pomodoro.sdPlugin  +  dist\PomodoroFocusTimer.streamDeckPlugin
# Usage: powershell -ExecutionPolicy Bypass -File build.ps1 [-Version 1.0.0]
#        A four-part version (1.0.0.1) is used as is: handy for a test install over the same release.
param([string]$Version = '0.1.0')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$root = $PSScriptRoot
$src = Join-Path $root 'src'
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null

$uuid = 'com.niqzen.pomodoro'
$name = 'Pomodoro Focus Timer'
$file = 'PomodoroFocusTimer'
$url = 'https://github.com/NiQzen/pomodoro-focus-timer'
$description = 'A Pomodoro timer for keys and dials: focus sessions, short and long breaks, a smooth live countdown ring, session dots, a chime at the end of each phase and a daily goal.'

$dir = Join-Path $dist ($uuid + '.sdPlugin')
# Empty the folder instead of deleting it, so an open shell or Explorer window there doesn't break the build
if (Test-Path $dir) { Get-ChildItem $dir -Force | Remove-Item -Recurse -Force }
New-Item -ItemType Directory -Force (Join-Path $dir 'bin') | Out-Null

Copy-Item (Join-Path $src 'plugin.js') (Join-Path $dir 'bin\plugin.js')
Copy-Item (Join-Path $src 'ui') (Join-Path $dir 'ui') -Recurse
Copy-Item (Join-Path $src 'imgs') (Join-Path $dir 'imgs') -Recurse
Copy-Item (Join-Path $src 'layouts') (Join-Path $dir 'layouts') -Recurse
Copy-Item (Join-Path $root 'LICENSE') (Join-Path $dir 'LICENSE.txt')

# Manifest: fill in the placeholders
$json = Get-Content (Join-Path $src 'manifest.json') -Raw -Encoding UTF8
$full = if ($Version.Split('.').Count -ge 4) { $Version } else { "$Version.0" }
$json = $json.Replace('{{UUID}}', $uuid).Replace('{{NAME}}', $name).Replace('{{VERSION}}', $full).Replace('{{URL}}', $url).Replace('{{DESCRIPTION}}', $description)
$m = $json | ConvertFrom-Json
[IO.File]::WriteAllText((Join-Path $dir 'manifest.json'), $json, (New-Object Text.UTF8Encoding $false))

# Package: a zip with the .sdPlugin folder at its root
$pkg = Join-Path $dist ($file + '.streamDeckPlugin')
if (Test-Path $pkg) { Remove-Item $pkg }
$zip = [IO.Compression.ZipFile]::Open($pkg, 'Create')
try {
  Get-ChildItem $dir -Recurse -File | ForEach-Object {
    $entry = $_.FullName.Substring($dist.Length + 1).Replace('\', '/')
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $entry, 'Optimal')
  }
} finally { $zip.Dispose() }
Write-Host "Built $pkg ($(@($m.Actions).Count) actions, version $full)"
