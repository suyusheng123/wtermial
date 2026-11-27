# WTerm shell integration for Windows PowerShell 5.1 and PowerShell 7.
# Emits FinalTerm / VS Code style markers:
#   OSC 133;A prompt start   OSC 133;B prompt end (input starts)
#   OSC 633;E;<cmd>;<nonce>  command line   OSC 133;C command executing
#   OSC 133;D[;<exit>]       command done   OSC 633;P;Cwd=<dir>;<nonce>
# Loaded after the user's profile, so a custom prompt (oh-my-posh, starship)
# is wrapped rather than replaced.

if ($Global:__WTerm) { return }
$Global:__WTerm = @{
    Nonce         = $env:WTERM_NONCE
    LastHistoryId = -1
    OrigPrompt    = $function:prompt
    OrigReadLine  = $null
}
Remove-Item Env:\WTERM_NONCE -ErrorAction SilentlyContinue

# Automated tests must not write into the user's PSReadLine history file.
if ($env:WTERM_NO_SHELL_HISTORY -and (Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue)) {
    Set-PSReadLineOption -HistorySaveStyle SaveNothing
}

# PSReadLine 2.0 (Windows PowerShell 5.1) echoes the typed line through the
# console codepage, so on e.g. codepage 437 typed Chinese shows as "??".
# Use UTF-8 (no BOM) for the console and for piping to native programs.
# Set WTERM_LEGACY_CODEPAGE=1 to keep the system codepage.
if (-not $env:WTERM_LEGACY_CODEPAGE) {
    try {
        $__wtermUtf8 = New-Object System.Text.UTF8Encoding $false
        [Console]::OutputEncoding = $__wtermUtf8
        [Console]::InputEncoding = $__wtermUtf8
        $Global:OutputEncoding = $__wtermUtf8
    } catch { }
    Remove-Variable __wtermUtf8 -ErrorAction SilentlyContinue
}

# Escapes to pure ASCII: non-ASCII text is sent as UTF-8 \xNN bytes because
# Windows PowerShell writes [Console]::Write through the legacy console
# codepage, which would turn e.g. Chinese into '?'.
function Global:__WTerm-Escape([string]$s) {
    if ($null -eq $s) { return '' }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($s)
    $sb = [System.Text.StringBuilder]::new($bytes.Length)
    foreach ($b in $bytes) {
        if ($b -eq 0x5c) { [void]$sb.Append('\\') }
        elseif ($b -eq 0x3b) { [void]$sb.Append('\x3b') }
        elseif ($b -lt 0x20 -or $b -ge 0x7f) { [void]$sb.Append(('\x{0:x2}' -f $b)) }
        else { [void]$sb.Append([char]$b) }
    }
    $sb.ToString()
}

function Global:prompt {
    # Capture status first: anything below overwrites $?.
    $ok = $global:?
    $lastExit = $global:LASTEXITCODE
    $e = [char]27; $a = [char]7
    $st = $Global:__WTerm
    $out = ''
    $hist = Get-History -Count 1
    if ($st.LastHistoryId -ne -1) {
        if ($null -eq $hist -or $hist.Id -eq $st.LastHistoryId) {
            $out += "$e]133;D$a"                       # empty line / Ctrl+C
        } else {
            $code = 0
            if (-not $ok) { $code = if ($lastExit) { $lastExit } else { 1 } }
            $out += "$e]133;D;$code$a"
        }
    }
    $loc = Get-Location
    if ($loc.Provider.Name -eq 'FileSystem') {
        $out += "$e]633;P;Cwd=$(__WTerm-Escape $loc.ProviderPath);$($st.Nonce)$a"
    }
    $out += "$e]133;A$a"
    $inner = if ($st.OrigPrompt) { & $st.OrigPrompt } else { "PS $loc> " }
    $out += [string]$inner
    $out += "$e]133;B$a"
    $st.LastHistoryId = if ($hist) { $hist.Id } else { 0 }
    $global:LASTEXITCODE = $lastExit
    $out
}

# Report the command line as soon as PSReadLine accepts it.
if (Get-Command PSConsoleHostReadLine -ErrorAction SilentlyContinue) {
    $Global:__WTerm.OrigReadLine = $function:PSConsoleHostReadLine
    function Global:PSConsoleHostReadLine {
        $cmd = & $Global:__WTerm.OrigReadLine
        $e = [char]27; $a = [char]7
        [Console]::Write("$e]633;E;$(__WTerm-Escape $cmd);$($Global:__WTerm.Nonce)$a$e]133;C$a")
        $cmd
    }
}
