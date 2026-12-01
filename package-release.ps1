[CmdletBinding()]
param([string]$OutputDirectory = (Join-Path $PSScriptRoot 'release'))

$ErrorActionPreference = 'Stop'
$manifest = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') | ConvertFrom-Json
if ($manifest.id -ne 'video-margin' -or $manifest.version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
    throw 'Invalid Video Margin release manifest.'
}
$release = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$plugin = Join-Path $release $manifest.id
$files = [ordered]@{
    'main.js' = 'dist.main.js'
    'manifest.json' = 'manifest.json'
    'styles.css' = 'styles.css'
    'licenses/dsh-fairy-zzz-MIT.txt' = 'licenses/dsh-fairy-zzz-MIT.txt'
    'licenses/Fairy-DSH-LICENSE.txt' = 'licenses/Fairy-DSH-LICENSE.txt'
    'licenses/Fairy-DSH-NOTICE.txt' = 'licenses/Fairy-DSH-NOTICE.txt'
    'licenses/Fairy-DSH-TRADEMARKS.md.txt' = 'licenses/Fairy-DSH-TRADEMARKS.md.txt'
    'licenses/liquid-glass-MIT.txt' = 'licenses/liquid-glass-MIT.txt'
    'licenses/liquid-glass-react-MIT.txt' = 'licenses/liquid-glass-react-MIT.txt'
    'licenses/README.md' = 'licenses/README.md'
}

# The loose export is also distributed, so refuse unexpected entries before copying.
foreach ($directory in @($release, $plugin)) {
    if (Test-Path -LiteralPath $directory) {
        $item = Get-Item -LiteralPath $directory -Force
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Release output must use ordinary directories.'
        }
    }
}
if (Test-Path -LiteralPath $plugin) {
    $unexpected = @(Get-ChildItem -LiteralPath $plugin -Recurse -Force | Where-Object {
        $relative = $_.FullName.Substring($plugin.Length + 1).Replace('\', '/')
        ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            ($_.PSIsContainer -and $relative -ne 'licenses') -or
            (!$_.PSIsContainer -and !$files.Contains($relative))
    })
    if ($unexpected.Count) { throw "Unexpected entries in the Video Margin output directory. Move them aside before packaging." }
}

node (Join-Path $PSScriptRoot 'build.cjs')
if ($LASTEXITCODE -ne 0) { throw 'Video Margin build failed.' }
New-Item -ItemType Directory -Force -Path (Join-Path $plugin 'licenses') | Out-Null
foreach ($entry in $files.GetEnumerator()) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $entry.Value) -Destination (Join-Path $plugin $entry.Key)
}

$archive = Join-Path $release "$($manifest.id)-$($manifest.version).zip"
$tempArchive = Join-Path $release ('.video-margin-' + [guid]::NewGuid().ToString('N') + '.zip')
try {
    $zip = [IO.Compression.ZipFile]::Open($tempArchive, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in $files.Keys) {
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, (Join-Path $plugin $name), "$($manifest.id)/$name") | Out-Null
        }
    } finally { $zip.Dispose() }
    Move-Item -LiteralPath $tempArchive -Destination $archive -Force
} finally {
    if (Test-Path -LiteralPath $tempArchive) { Remove-Item -LiteralPath $tempArchive }
}
Get-FileHash -LiteralPath $archive -Algorithm SHA256
