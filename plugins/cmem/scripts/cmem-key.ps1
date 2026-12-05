<#
  cmem-key.ps1 - the OpenRouter key store for CMem.

  Usage (in your own terminal, never in the chat):
    pwsh -File cmem-key.ps1 set     # type the key at a masked prompt
    pwsh -File cmem-key.ps1 check   # prints "set" or "not set"
    pwsh -File cmem-key.ps1 where   # prints the store kind and its location
    pwsh -File cmem-key.ps1 get     # prints the key; only for the CMem module to call

  Stores:
    Windows: DPAPI current-user file ~/.claude/cmem/secrets/openrouter.key, locked to you with icacls
    macOS:   Keychain via `security`, service cmem-openrouter, account $env:USER
    Linux:   `secret-tool` (service cmem-openrouter) when on PATH and it can store,
             else ~/.claude/cmem/secrets/openrouter.key (mode 600, not encrypted, with a warning)

  Only `get` ever writes the key, and only to stdout. -Os and -KeyFile can be given for tests.
  Windows PowerShell 5.1 and PowerShell 7 compatible.
#>
param(
    [Parameter(Position = 0)][string]$Command,
    [string]$Os,
    [string]$KeyFile
)

$ErrorActionPreference = 'Stop'
$script:Service = 'cmem-openrouter'

function Stop-CMemKey([string]$Message, [int]$Code = 1) {
    [Console]::Error.WriteLine("cmem-key: $Message")
    exit $Code
}

function Get-CMemOs([string]$Given) {
    if ($Given) { return $Given.ToLowerInvariant() }
    if (Get-Variable -Name IsMacOS -ValueOnly -ErrorAction SilentlyContinue) { return 'macos' }
    if (Get-Variable -Name IsLinux -ValueOnly -ErrorAction SilentlyContinue) { return 'linux' }
    return 'windows'
}

function Get-CMemHome {
    if ($env:USERPROFILE) { return $env:USERPROFILE }
    return $HOME
}

function Get-CMemUser {
    if ($env:USER) { return $env:USER }
    if ($env:USERNAME) { return $env:USERNAME }
    return [Environment]::UserName
}

function Get-CMemKeyFile {
    return (Join-Path (Join-Path (Join-Path (Join-Path (Get-CMemHome) '.claude') 'cmem') 'secrets') 'openrouter.key')
}

function ConvertTo-CMemWinArg([string]$s) {
    if ($s -and $s -notmatch '[\s"]') { return $s }
    $q = $s -replace '(\\*)"', '$1$1\"'
    $q = $q -replace '(\\+)$', '$1$1'
    return '"' + $q + '"'
}

# Starts a command without a shell, writes $Stdin (no newline added), returns ExitCode and Stdout.
# Stderr is captured and dropped, never printed.
function Invoke-CMemRun([string]$Exe, [string[]]$ArgList, [string]$Stdin) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    if ($null -ne $psi.PSObject.Properties['ArgumentList']) { foreach ($a in $ArgList) { $psi.ArgumentList.Add($a) } }
    else { $psi.Arguments = (@($ArgList | ForEach-Object { ConvertTo-CMemWinArg $_ }) -join ' ') }
    $proc = [System.Diagnostics.Process]::Start($psi)
    $errTask = $proc.StandardError.ReadToEndAsync()
    if ($Stdin) { $proc.StandardInput.Write($Stdin) }
    $proc.StandardInput.Close()
    $out = $proc.StandardOutput.ReadToEnd()
    $proc.WaitForExit()
    $null = $errTask.Result
    [pscustomobject]@{ ExitCode = $proc.ExitCode; Stdout = $out }
}

function Test-CMemHasCommand([string]$Name) {
    return [bool](Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue)
}

function ConvertFrom-CMemSecure([Security.SecureString]$Secure) {
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($Secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringUni($ptr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($ptr) }
}

# windows-dpapi, macos-keychain, linux-secret-tool or linux-file.
function Get-CMemStoreKind([string]$O) {
    switch ($O) {
        'windows' { return 'windows-dpapi' }
        'macos' { return 'macos-keychain' }
        'linux' { if (Test-CMemHasCommand 'secret-tool') { return 'linux-secret-tool' } else { return 'linux-file' } }
        default { Stop-CMemKey "unsupported OS '$O' for the key store" 2 }
    }
}

# Returns the key, or $null when none is stored. Never prints it.
function Read-CMemKey([string]$Kind, [string]$File) {
    $user = Get-CMemUser
    switch ($Kind) {
        'windows-dpapi' {
            if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return $null }
            try {
                $enc = ([IO.File]::ReadAllText($File)).Trim()
                if (-not $enc) { return $null }
                $plain = ConvertFrom-CMemSecure (ConvertTo-SecureString -String $enc)
                if (-not $plain) { return $null }
                return $plain
            }
            catch { return $null }
        }
        'macos-keychain' {
            $r = Invoke-CMemRun 'security' @('find-generic-password', '-s', $script:Service, '-a', $user, '-w') ''
            if ($r.ExitCode -ne 0 -or -not ([string]$r.Stdout).Trim()) { return $null }
            return ([string]$r.Stdout).Trim()
        }
        'linux-secret-tool' {
            $r = Invoke-CMemRun 'secret-tool' @('lookup', 'service', $script:Service, 'account', $user) ''
            if ($r.ExitCode -eq 0 -and ([string]$r.Stdout).Trim()) { return ([string]$r.Stdout).Trim() }
            # `set` fell back to the mode-600 file when secret-tool could not store the key.
            if (Test-Path -LiteralPath $File -PathType Leaf) {
                $plain = ([IO.File]::ReadAllText($File)).Trim()
                if ($plain) { return $plain }
            }
            return $null
        }
        'linux-file' {
            if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return $null }
            $plain = ([IO.File]::ReadAllText($File)).Trim()
            if ($plain) { return $plain }
            return $null
        }
    }
    return $null
}

# Unix key file: the folder is set to 700 and the empty file to 600 before the key is written.
function Write-CMemKeyFile([string]$File, [string]$Plain) {
    $dir = Split-Path -Parent $File
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $r = Invoke-CMemRun 'chmod' @('700', $dir) ''
    if ($r.ExitCode -ne 0) { Stop-CMemKey "chmod 700 failed on $dir; key not written" }
    [IO.File]::WriteAllText($File, '')
    $r = Invoke-CMemRun 'chmod' @('600', $File) ''
    if ($r.ExitCode -ne 0) { Stop-CMemKey "chmod 600 failed on $File; key not written" }
    [IO.File]::WriteAllText($File, $Plain)
}

# Stores the key; returns the lines to show the user (never the key itself).
function Save-CMemKey([string]$Kind, [string]$File, [Security.SecureString]$Secure) {
    if ($null -eq $Secure -or $Secure.Length -eq 0) { Stop-CMemKey 'no key entered; nothing written' }
    $user = Get-CMemUser
    if ($Kind -eq 'windows-dpapi') {
        $dir = Split-Path -Parent $File
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        # Create the file empty, lock it to the current user, then write the encrypted key.
        [IO.File]::WriteAllText($File, '')
        $r = Invoke-CMemRun 'icacls.exe' @($File, '/inheritance:r', '/grant:r', "${env:USERNAME}:(R,W)") ''
        if ($r.ExitCode -ne 0) { Stop-CMemKey "icacls failed on $File; key not written" }
        [IO.File]::WriteAllText($File, (ConvertFrom-SecureString -SecureString $Secure))
        return @("key stored (DPAPI, current user only) in $File")
    }
    $plain = ConvertFrom-CMemSecure $Secure
    try {
        if ($plain -match '[\r\n]') { Stop-CMemKey 'the key contains a line break; nothing written' }
        switch ($Kind) {
            'macos-keychain' {
                # The key goes to `security -i` on stdin, so it is not on any command line.
                $q = '"' + ($plain -replace '\\', '\\' -replace '"', '\"') + '"'
                $cmd = "add-generic-password -U -s $($script:Service) -a `"$user`" -l `"CMem OpenRouter API key`" -w $q`n"
                $r = Invoke-CMemRun 'security' @('-i') $cmd
                $cmd = $null
                if ($r.ExitCode -ne 0) { Stop-CMemKey "security could not store the key in the Keychain (exit $($r.ExitCode))" }
                # Read the key back and compare it in memory; neither value is ever printed.
                $back = Read-CMemKey $Kind $File
                $same = ($back -ceq $plain)
                $back = $null
                if (-not $same) { Stop-CMemKey 'the Keychain did not keep the key (the key read back does not match); run set again' }
                return @("key stored in the macOS Keychain (service $($script:Service), account $user)")
            }
            'linux-secret-tool' {
                $r = Invoke-CMemRun 'secret-tool' @('store', '--label', 'CMem OpenRouter API key', 'service', $script:Service, 'account', $user) $plain
                if ($r.ExitCode -eq 0) { return @("key stored with secret-tool (service $($script:Service), account $user)") }
                Write-CMemKeyFile $File $plain
                return @(
                    "secret-tool could not store the key (exit $($r.ExitCode)); stored it in $File instead (mode 600, readable only by you)",
                    'warning: this file is NOT encrypted; unlock your keyring and run set again to use it'
                )
            }
            'linux-file' {
                Write-CMemKeyFile $File $plain
                return @(
                    "key stored in $File (mode 600, readable only by you)",
                    'warning: this file is NOT encrypted (secret-tool not found); install libsecret-tools and run set again to use the keyring'
                )
            }
        }
    }
    finally { $plain = $null }
}

$o = Get-CMemOs $Os
$kind = Get-CMemStoreKind $o
if (-not $KeyFile) { $KeyFile = Get-CMemKeyFile }
$cmdName = if ($Command) { $Command.Trim().ToLowerInvariant() } else { '' }

switch ($cmdName) {
    'set' {
        $secure = Read-Host -Prompt 'OpenRouter API key (input hidden)' -AsSecureString
        foreach ($line in (Save-CMemKey $kind $KeyFile $secure)) { Write-Output $line }
        exit 0
    }
    'get' {
        $plain = Read-CMemKey $kind $KeyFile
        if (-not $plain) { exit 1 }
        [Console]::Out.Write($plain)
        $plain = $null
        exit 0
    }
    'check' {
        $plain = Read-CMemKey $kind $KeyFile
        $isSet = [bool]$plain
        $plain = $null
        if ($isSet) { Write-Output 'set' } else { Write-Output 'not set' }
        exit 0
    }
    'where' {
        $user = Get-CMemUser
        $location = switch ($kind) {
            'windows-dpapi' { "file $KeyFile (DPAPI, this Windows user)" }
            'macos-keychain' { "Keychain service $($script:Service), account $user" }
            'linux-secret-tool' { "secret-tool attributes service=$($script:Service) account=$user (fallback file $KeyFile)" }
            'linux-file' { "file $KeyFile (mode 600, not encrypted)" }
        }
        Write-Output "store: $kind"
        Write-Output "location: $location"
        exit 0
    }
    default {
        Stop-CMemKey 'usage: cmem-key.ps1 set|get|check|where' 2
    }
}
