# Installs the agenthub CLI on Windows:
#
#   irm https://get.theagenthub.app/install.ps1 | iex
#
# Settings, all optional (set them first, like $env:AGENTHUB_VERSION = "v0.2.0"):
#   AGENTHUB_VERSION        a specific release instead of the latest
#   AGENTHUB_INSTALL_DIR    where to put it (default %LOCALAPPDATA%\Programs\agenthub)
#   AGENTHUB_DOWNLOAD_URL   another server with the same layout as get.theagenthub.app (https, or http on localhost)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar makes Invoke-WebRequest very slow
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

& {
  $defaultBase = 'https://get.theagenthub.app'
  $base = if ($env:AGENTHUB_DOWNLOAD_URL) { $env:AGENTHUB_DOWNLOAD_URL.TrimEnd('/') } else { $defaultBase }
  # https only; plain http is allowed just for a server on this machine.
  $baseUri = $null
  $baseOk = [Uri]::TryCreate($base, [UriKind]::Absolute, [ref]$baseUri) -and -not $baseUri.UserInfo -and
    ($baseUri.Scheme -eq 'https' -or ($baseUri.Scheme -eq 'http' -and $baseUri.Host -in @('localhost', '127.0.0.1', '[::1]', '::1')))
  if (-not $baseOk) { throw "agenthub install: AGENTHUB_DOWNLOAD_URL must start with https:// (http:// is only allowed for localhost), got $base" }
  $dir = if ($env:AGENTHUB_INSTALL_DIR) { $env:AGENTHUB_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\agenthub' }

  $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  # Windows on ARM runs the x64 build through emulation.
  if ($arch -ne 'AMD64' -and $arch -ne 'ARM64') { throw "agenthub install: no build for $arch" }
  $file = 'agenthub-windows-x64.exe'

  $version = $env:AGENTHUB_VERSION
  if (-not $version) { $version = (Invoke-RestMethod -UseBasicParsing "$base/latest").Trim() }
  if (-not $version.StartsWith('v')) { $version = "v$version" }
  # The version ends up in URLs (the checksum one points at GitHub), so it has to look like one.
  if ($version -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$') { throw "agenthub install: the version `"$version`" isn't a release version (expected something like v1.2.3)" }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("agenthub-" + [guid]::NewGuid())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "Downloading agenthub $version (windows-x64)..."
    Invoke-WebRequest -UseBasicParsing "$base/releases/$version/$file" -OutFile (Join-Path $tmp $file)
    # On the default server the checksums come from the GitHub release of the same version, so a
    # compromised download server can't vouch for its own binary.
    $sumsUrl = if ($base -eq $defaultBase) { "https://github.com/division-software/theagenthub/releases/download/$version/SHA256SUMS" } else { "$base/releases/$version/SHA256SUMS" }
    try { $sums = (Invoke-WebRequest -UseBasicParsing $sumsUrl).Content }
    catch { throw "agenthub install: couldn't download $sumsUrl; not installing without a checksum" }
    if ($sums -is [byte[]]) { $sums = [Text.Encoding]::UTF8.GetString($sums) }
    $line = $sums -split "`n" | Where-Object { ($_ -split '\s+')[1] -in @($file, "*$file") } | Select-Object -First 1
    if (-not $line) { throw "agenthub install: $file isn't listed in SHA256SUMS" }
    $expected = ($line -split '\s+')[0].ToLower()
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $file)).Hash.ToLower()
    if ($actual -ne $expected) { throw "agenthub install: checksum mismatch for $file, not installing" }

    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $exe = Join-Path $dir 'agenthub.exe'
    Move-Item -Force (Join-Path $tmp $file) $exe
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
  Write-Host "Installed agenthub $version to $exe"

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $dir)) {
    [Environment]::SetEnvironmentVariable('Path', ($(if ($userPath) { "$userPath;" } else { '' }) + $dir), 'User')
    $env:Path = "$env:Path;$dir"
    Write-Host "Added $dir to your PATH (new terminals pick it up)."
  }
  Write-Host ''
  Write-Host 'Next: agenthub login --hub https://hub.theagenthub.app'
}
