#Requires -Version 5.1
<#
.SYNOPSIS
  ARI Installer — Windows Bootstrapper (PowerShell)
  Installs Node.js via winget, then hands off to install.js.

.DESCRIPTION
  Usage (run in PowerShell):
    irm https://raw.githubusercontent.com/ARIsoftware/ARI/main/scripts/install.ps1 | iex

  Installs the latest ARI release by default. To install a specific release, or
  the unreleased tip of main:
    $env:ARI_VERSION="2.0.5"; irm https://raw.githubusercontent.com/ARIsoftware/ARI/main/scripts/install.ps1 | iex
    $env:ARI_VERSION="edge"; irm https://raw.githubusercontent.com/ARIsoftware/ARI/main/scripts/install.ps1 | iex

  To install from a specific branch (ARI_VERSION is then ignored):
    $env:ARI_BRANCH="develop"; irm https://raw.githubusercontent.com/ARIsoftware/ARI/main/scripts/install.ps1 | iex

  Install transcripts are written by default to $env:TEMP\ari-install-*.log so
  you can paste them when asking for help. To disable transcript logging:
    $env:ARI_LOG="0"; irm https://raw.githubusercontent.com/ARIsoftware/ARI/main/scripts/install.ps1 | iex

  Note: the transcript may contain your local Postgres password if winget
  echoes its command line. Skim before sharing publicly; redact any line
  containing "--superpassword" or "DATABASE_URL".
#>

# Wrapped in a scriptblock so that `return` and `throw` exit cleanly when
# this is run via `irm | iex`. Bare `exit` would terminate the host PowerShell
# session, which closes the user's terminal window.
& {
    Set-StrictMode -Version Latest
    $ErrorActionPreference = "Stop"

    # ── Colors ───────────────────────────────────────────────────────────────

    function Write-OK    { param($msg) Write-Host "  ✔ $msg" -ForegroundColor Green }
    function Write-Warn  { param($msg) Write-Host "  ⚠ $msg" -ForegroundColor Yellow }
    function Write-Err   { param($msg) Write-Host "  ✘ $msg" -ForegroundColor Red }
    function Write-Info  { param($msg) Write-Host "  $msg" -ForegroundColor Cyan }

    # ── winget check ─────────────────────────────────────────────────────────

    function Test-Winget {
        try { $null = Get-Command winget -ErrorAction Stop; return $true }
        catch { return $false }
    }

    # ── Node.js ──────────────────────────────────────────────────────────────

    function Find-NodeExe {
        $candidates = @("$env:ProgramFiles\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")
        $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
        if ($programFilesX86) {
            $candidates += (Join-Path $programFilesX86 'nodejs\node.exe')
        }
        foreach ($candidate in $candidates) {
            if (Test-Path $candidate) { return $candidate }
        }
        return $null
    }

    function Install-NodeJS {
        Write-Info "Node.js (v$MinNode+) is required but not installed or outdated."
        Write-Host "  Node.js is the JavaScript runtime that powers ARI."
        Write-Host ""
        $yn = Read-Host "  Install Node.js via winget? [Y/n]"
        if ([string]::IsNullOrWhiteSpace($yn)) { $yn = "Y" }
        if ($yn -notmatch "^[Yy]") {
            throw "Node.js v$MinNode+ is required. Cannot continue without it."
        }

        # --source winget pins to the community source and avoids the multi-
        # source ambiguity that happens when msstore's cert validation fails
        # (common on AMIs / corporate-proxied boxes). Without this winget
        # exits with "specify --source" and never installs anything.
        winget install -e --id OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements
        $wingetExit = $LASTEXITCODE

        $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
        $userPath    = [System.Environment]::GetEnvironmentVariable("Path", "User")
        $env:Path = (@($machinePath, $userPath) | Where-Object { $_ }) -join ";"
        $nodeExe = Find-NodeExe
        if ($nodeExe) {
            $nodeDir = Split-Path -Parent $nodeExe
            if (($env:Path -split ';') -notcontains $nodeDir) {
                $env:Path = "$nodeDir;$env:Path"
            }
            Write-OK "Node.js installed"
            return
        }

        # winget exited but node.exe isn't where we expected.
        throw "winget did not install Node.js (exit code $wingetExit). Install Node.js manually from https://nodejs.org/ and re-run."
    }

    function Resolve-NodeCommand {
        $cmd = Get-Command node -ErrorAction SilentlyContinue
        if ($cmd) { return $cmd.Source }
        return Find-NodeExe
    }

    # SYNC: MIN_NODE_VERSION in scripts/install.mjs.
    $MinNode = "22.19.0"

    function Test-NodeVersion([string]$version) {
        $parsed = $null
        if (-not [version]::TryParse(($version -replace '-.*$', ''), [ref]$parsed)) { return $false }
        return $parsed -ge [version]$MinNode
    }

    function Get-NodeVersion {
        try {
            $ver = (node --version 2>$null) -replace '^v', ''
            return $ver
        } catch {
            return $null
        }
    }

    # ── Logging (default-on; disable with $env:ARI_LOG="0") ─────────────────

    # Default-on for hackathon support: every install writes a transcript so
    # participants can paste it when stuck. Set $env:ARI_LOG="0" to disable.
    $logPath = $null
    if ($env:ARI_LOG -ne "0") {
        $logPath = Join-Path $env:TEMP "ari-install-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"
        try {
            Start-Transcript -Path $logPath -Force | Out-Null
            Write-Host "  Logging this session to:" -ForegroundColor Cyan
            Write-Host "    $logPath" -ForegroundColor Cyan
            Write-Host ""
        } catch {
            Write-Warn "Could not start log: $($_.Exception.Message)"
            $logPath = $null
        }
    }

    # ── Main ─────────────────────────────────────────────────────────────────

    try {
        if (-not (Test-Winget)) {
            Write-Err "winget is required but not found."
            Write-Host ""
            Write-Host "  winget is pre-installed on Windows 10 (1809+) and Windows 11."
            Write-Host "  If missing, install 'App Installer' from the Microsoft Store:"
            Write-Host "  https://apps.microsoft.com/detail/9NBLGGH4NNS1" -ForegroundColor Blue
            Write-Host ""
            return
        }

        Write-Host ""

        $nodeVer = Get-NodeVersion
        $needInstall = $true
        if ($nodeVer) {
            if (Test-NodeVersion $nodeVer) {
                $needInstall = $false
            } else {
                Write-Warn "Node.js v$nodeVer found, but ARI needs v$MinNode or newer."
            }
        }
        if ($needInstall) { Install-NodeJS }

        # nvm-windows or fnm can still put an older one first on PATH.
        $nodeVer = Get-NodeVersion
        if (-not (Test-NodeVersion $nodeVer)) {
            throw "ARI needs Node.js v$MinNode or newer (found: $nodeVer). Install the current LTS from https://nodejs.org/ and re-run."
        }

        # The installer is ESM (scripts/install.mjs) and must keep its .mjs
        # extension when run from TEMP — there's no package.json there to
        # declare module type. Older branches only have a CJS scripts/install.js.
        if (-not $env:ARI_BRANCH) { $env:ARI_BRANCH = "main" }
        # ARI_BRANCH goes into a URL and a git command — allow only branch-name
        # characters, and reject dot segments (../../other/repo would traverse
        # the raw.githubusercontent path onto a different repository).
        if ($env:ARI_BRANCH -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]*$' -or $env:ARI_BRANCH -like '*..*') {
            Write-Err "Invalid ARI_BRANCH: '$($env:ARI_BRANCH)'"
            return
        }
        $installMjsUrl = "https://raw.githubusercontent.com/ARIsoftware/ARI/$($env:ARI_BRANCH)/scripts/install.mjs"
        $installJsUrl = "https://raw.githubusercontent.com/ARIsoftware/ARI/$($env:ARI_BRANCH)/scripts/install.js"
        $scriptDir = $null
        try {
            if ($MyInvocation.MyCommand.Path) {
                $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
            }
        } catch {
            $scriptDir = $null
        }
        $localMjs = if ($scriptDir) { Join-Path $scriptDir "install.mjs" } else { $null }
        $localJs = if ($scriptDir) { Join-Path $scriptDir "install.js" } else { $null }

        $installJs = Join-Path $env:TEMP "ari-install-$PID.mjs"
        $downloaded = $false
        try {
            Invoke-WebRequest -Uri $installMjsUrl -OutFile $installJs -UseBasicParsing -ErrorAction Stop
            $downloaded = $true
        } catch {
            if ($localMjs -and (Test-Path $localMjs)) {
                Copy-Item $localMjs $installJs
                $downloaded = $true
            }
        }

        if (-not $downloaded) {
            # Legacy fallback: branch predates install.mjs — fetch the CJS installer.
            $installJs = Join-Path $env:TEMP "ari-install-$PID.js"
            try {
                Invoke-WebRequest -Uri $installJsUrl -OutFile $installJs -UseBasicParsing -ErrorAction Stop
                $downloaded = $true
            } catch {
                if ($localJs -and (Test-Path $localJs)) {
                    Copy-Item $localJs $installJs
                    $downloaded = $true
                }
            }
            # Safety net: if the .js turns out to be ESM, give it the .mjs extension.
            if ($downloaded -and (Select-String -Path $installJs -Pattern '^(import|export) ' -Quiet)) {
                $installMjs = [System.IO.Path]::ChangeExtension($installJs, ".mjs")
                Move-Item $installJs $installMjs -Force
                $installJs = $installMjs
            }
        }

        if (-not $downloaded) {
            Write-Err "Failed to download the installer and no local copy found."
            return
        }

        Write-Host ""

        $env:ARI_PLATFORM = "win32"
        $env:ARI_PKG_MGR = "winget"
        # install.js writes the install path here when the clone succeeds, so
        # the outer scope can cd the user into it after this scriptblock exits.
        $env:ARI_INSTALL_DIR_FILE = [System.IO.Path]::GetTempFileName()

        $nodeCmd = Resolve-NodeCommand
        if (-not $nodeCmd) {
            Write-Err "Node.js was installed but 'node' is not on PATH yet."
            Write-Host ""
            Write-Host "  Close this PowerShell window, open a new Administrator PowerShell, and re-run:"
            Write-Host "    irm https://ari.software/install-win | iex" -ForegroundColor Cyan
            Write-Host ""
            return
        }

        & $nodeCmd $installJs
        Remove-Item $installJs -Force -ErrorAction SilentlyContinue
    } catch {
        Write-Host ""
        Write-Err $_.Exception.Message
        Write-Host ""
    } finally {
        if ($logPath) {
            try { Stop-Transcript | Out-Null } catch {}
            Write-Host ""
            Write-Host "  Log saved to: $logPath" -ForegroundColor Cyan
            Write-Host "  Share this file when reporting issues." -ForegroundColor Gray
            Write-Host ""
        }
    }
}

# Outside the scriptblock so Set-Location lands in the caller's PowerShell
# scope and survives `irm | iex`. Mirrors the bash installer's `cd` behavior.
if ($env:ARI_INSTALL_DIR_FILE -and (Test-Path $env:ARI_INSTALL_DIR_FILE)) {
    try {
        $installedDir = (Get-Content $env:ARI_INSTALL_DIR_FILE -Raw -ErrorAction Stop).Trim()
        if ($installedDir -and (Test-Path $installedDir)) {
            Set-Location $installedDir
        }
    } catch { }
    Remove-Item $env:ARI_INSTALL_DIR_FILE -Force -ErrorAction SilentlyContinue
    Remove-Item Env:\ARI_INSTALL_DIR_FILE -ErrorAction SilentlyContinue
}
