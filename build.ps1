<#
.SYNOPSIS
  Builds WTerm: checks, wails build (frontend + Go), and the helper tools.

.DESCRIPTION
  Output:
    build\bin\wterm.exe      the app (frontend and bundled ConPTY embedded)
    build\tools\flood.exe    output generator for stress runs
    build\tools\tuiedit.exe  TUI line-editor probe used by the self-test
    build\tools\aisim.mjs    AI CLI simulator used by profile runs

.PARAMETER Clean
  Clean build\bin before building (wails build -clean).
.PARAMETER Test
  Run the Go tests before building (package by package, so timing tests
  are not disturbed by each other).
.PARAMETER SelfTest
  After building, run the in-window self-test against a temporary data
  folder. It opens a WTerm window for about two minutes and overwrites the
  clipboard.
.PARAMETER NoTools
  Skip building the helper tools.
.PARAMETER CopyTo
  Also copy wterm.exe into this folder.

.EXAMPLE
  .\build.ps1
.EXAMPLE
  .\build.ps1 -Clean -Test -SelfTest
#>
[CmdletBinding()]
param(
    [switch]$Clean,
    [switch]$Test,
    [switch]$SelfTest,
    [switch]$NoTools,
    [string]$CopyTo = ''
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$wailsVersion = 'v2.10.1'
$started = Get-Date

function Step([string]$text) {
    Write-Host ''
    Write-Host "==> $text" -ForegroundColor Cyan
}

function Fail([string]$text) {
    Write-Host ''
    Write-Host "BUILD FAILED: $text" -ForegroundColor Red
    exit 1
}

# Runs a native command; stops the build when it exits non-zero.
function Run([string]$what, [scriptblock]$cmd) {
    & $cmd
    if ($LASTEXITCODE -ne 0) { Fail "$what (exit code $LASTEXITCODE)" }
}

function Find-Wails {
    $cmd = Get-Command wails -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $gopath = (& go env GOPATH).Trim()
    foreach ($dir in ($gopath -split ';')) {
        $p = Join-Path $dir 'bin\wails.exe'
        if (Test-Path $p) { return $p }
    }
    return $null
}

Push-Location $root
try {
    # ---- toolchain ---------------------------------------------------------
    Step 'Checking toolchain'
    if (-not (Get-Command go -ErrorAction SilentlyContinue)) { Fail 'Go not found in PATH (Go 1.25 required)' }
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail 'npm not found in PATH (Node 18+ required)' }
    $wails = Find-Wails
    if (-not $wails) {
        Fail "wails CLI not found. Install it once with: go install github.com/wailsapp/wails/v2/cmd/wails@$wailsVersion"
    }
    Write-Host ("  " + (& go version))
    Write-Host ("  node " + (& node --version))
    Write-Host "  wails $wails"

    # wails cannot overwrite the exe while it runs.
    $exe = Join-Path $root 'build\bin\wterm.exe'
    $running = Get-Process wterm -ErrorAction SilentlyContinue | Where-Object {
        try { $_.Path -eq $exe } catch { $false }
    }
    if ($running) {
        Fail ("build\bin\wterm.exe is running (pid " + (($running | ForEach-Object { $_.Id }) -join ', ') + '). Close it first.')
    }

    # ---- checks ------------------------------------------------------------
    Step 'go vet'
    Run 'go vet' { go vet . ./internal/... ./cmd/... }

    $unformatted = & gofmt -l .
    if ($unformatted) { Fail ("gofmt: these files need formatting:`n  " + ($unformatted -join "`n  ")) }

    if ($Test) {
        Step 'go test'
        Run 'go test' { go test -count=1 -p 1 ./... }
    }

    # ---- app ---------------------------------------------------------------
    Step 'wails build (bindings, frontend, Go)'
    $wailsArgs = @('build', '-trimpath')
    if ($Clean) { $wailsArgs += '-clean' }
    Run 'wails build' { & $wails @wailsArgs }
    if (-not (Test-Path $exe)) { Fail "wails reported success but $exe is missing" }

    # ---- helper tools ------------------------------------------------------
    if (-not $NoTools) {
        Step 'Helper tools -> build\tools'
        $tools = Join-Path $root 'build\tools'
        New-Item -ItemType Directory -Force $tools | Out-Null
        Run 'go build flood' { go build -trimpath -o (Join-Path $tools 'flood.exe') ./cmd/flood }
        Run 'go build tuiedit' { go build -trimpath -o (Join-Path $tools 'tuiedit.exe') ./cmd/tuiedit }
        Copy-Item -Force (Join-Path $root 'cmd\aisim\aisim.mjs') (Join-Path $tools 'aisim.mjs')
    }

    if ($CopyTo) {
        Step "Copying wterm.exe to $CopyTo"
        New-Item -ItemType Directory -Force $CopyTo | Out-Null
        Copy-Item -Force $exe (Join-Path $CopyTo 'wterm.exe')
    }

    # ---- self-test ---------------------------------------------------------
    if ($SelfTest) {
        Step 'In-window self-test (about 2 minutes; overwrites the clipboard)'
        $data = Join-Path ([IO.Path]::GetTempPath()) ("wterm-selftest-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
        New-Item -ItemType Directory -Force $data | Out-Null
        $out = Join-Path $data 'selftest.json'
        $env:WTERM_DATA_DIR = $data
        $env:WTERM_STRESS = '{"selftest":true}'
        $env:WTERM_STRESS_OUT = $out
        try {
            # Started from the repo root so the self-test finds build\tools.
            $p = Start-Process -FilePath $exe -WorkingDirectory $root -PassThru
            if (-not $p.WaitForExit(400000)) {
                Stop-Process -Id $p.Id -Force
                Fail 'self-test did not finish within 400 s'
            }
        } finally {
            Remove-Item Env:WTERM_DATA_DIR, Env:WTERM_STRESS, Env:WTERM_STRESS_OUT -ErrorAction SilentlyContinue
        }
        if (-not (Test-Path $out)) { Fail "self-test wrote no result ($out)" }
        $r = Get-Content $out -Raw -Encoding UTF8 | ConvertFrom-Json
        $count = @($r.results.PSObject.Properties).Count
        if ($r.results -is [array]) { $count = $r.results.Count }
        if (-not $r.passed) { Fail ("self-test: " + (@($r.fails) -join ', ') + " failed (details: $out)") }
        Write-Host "  self-test passed ($count checks)" -ForegroundColor Green
        Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue
    }

    # ---- summary -----------------------------------------------------------
    $f = Get-Item $exe
    $secs = [math]::Round(((Get-Date) - $started).TotalSeconds)
    Write-Host ''
    Write-Host "BUILD OK in $secs s" -ForegroundColor Green
    Write-Host ("  {0}  {1:N1} MB  {2}" -f $f.FullName, ($f.Length / 1MB), $f.LastWriteTime)
    if (-not $NoTools) { Write-Host "  tools: $(Join-Path $root 'build\tools')" }
} finally {
    Pop-Location
}
