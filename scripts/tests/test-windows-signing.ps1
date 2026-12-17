# Run in a separate pwsh process on Linux. Only disposable files and stub
# commands are used, including for the Windows SDK and installer operations.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$scripts = Split-Path $PSScriptRoot
$env:RUNNER_TEMP = [IO.Directory]::CreateTempSubdirectory('canvaz signing ').FullName
$env:CERTUM_THUMBPRINT = 'A' * 40
$env:CERTUM_EMAIL = $null
$env:CERTUM_TOTP_SECRET = $null
$env:CANVAZ_VERSION = 'v1.2.3'

function Expect-Failure([scriptblock]$Action, [string]$Message) {
    try { & $Action } catch {
        if ($_.Exception.Message -like "*$Message*") { return }
        throw
    }
    throw "Expected failure containing $Message"
}

function java {
    if ($env:JSIGN_STOREPASS -or $env:CERTUM_EMAIL -or $env:CERTUM_TOTP_SECRET -or
        $args -notcontains "-Djsign.cachedir=$cache" -or $args -notcontains 'CERTUMCLOUD' -or
        $args -notcontains 'canvaz-session|!' -or
        $args -notcontains 'RFC3161' -or $args -notcontains $env:CERTUM_THUMBPRINT -or
        $args -match 'fixture-seed' -or $args[-1] -ne "Rusty's setup.exe") { throw 'Unexpected Jsign arguments' }
    $global:LASTEXITCODE = 1
}

function Start-Process {
    param($FilePath, $ArgumentList, [switch]$Wait, [switch]$PassThru)
    if ($FilePath -eq 'msiexec.exe') {
        New-Item -ItemType File -Force 'canvaz-msi/app/canvaz.exe' | Out-Null
    } elseif ($FilePath -like '*-setup.exe') {
        New-Item -ItemType File -Force 'app/canvaz.exe', 'app/uninstall.exe' | Out-Null
    } else { throw "Unexpected process $FilePath" }
    return @{ ExitCode = 0 }
}
function Get-ItemPropertyValue { return (Join-Path $env:RUNNER_TEMP 'app') }
function Get-AuthenticodeSignature($LiteralPath) {
    if (!(Test-Path -LiteralPath $LiteralPath)) { throw "Missing $LiteralPath" }
    $verified.Add($LiteralPath)
    return @{
        Status = 'Valid'
        TimeStamperCertificate = $timestamp
        SignerCertificate = @{ Thumbprint = $signer }
    }
}

Push-Location $env:RUNNER_TEMP
try {
    & "$scripts/sign-windows.ps1" 'WixUIExtension.dll'
    $cache = Join-Path $env:RUNNER_TEMP 'canvaz-jsign'
    $env:CERTUM_TOTP_SECRET = 'fixture-seed'
    Expect-Failure { & "$scripts/sign-windows.ps1" "Rusty's setup.exe" } 'Unexpected signing credentials'
    $env:CERTUM_TOTP_SECRET = $null
    Expect-Failure { & "$scripts/sign-windows.ps1" "Rusty's setup.exe" } 'Missing signing session'
    New-Item -ItemType Directory $cache | Out-Null
    Expect-Failure { & "$scripts/sign-windows.ps1" "Rusty's setup.exe" } 'Jsign failed'
    if ($env:JSIGN_STOREPASS) { throw 'Credentials leaked after failure' }

    ${env:ProgramFiles(x86)} = $env:RUNNER_TEMP
    $tool = New-Item -ItemType File -Force 'Windows Kits/10/bin/10.0.22000.0/x64/signtool.exe'
    Set-Content $tool.FullName '#!/bin/sh', 'exit "$VERIFY_STATUS"'
    chmod +x $tool.FullName
    New-Item -ItemType Directory 'release-assets', 'src-tauri' | Out-Null
    Copy-Item "$scripts/../src-tauri/tauri.conf.json" src-tauri
    New-Item -ItemType File -Force "bundles/Rusty's App_1.2.3_x64-setup.exe" | Out-Null
    $verify = { & "$scripts/verify-windows-signatures.ps1" }
    Expect-Failure $verify 'Expected exactly one'
    New-Item -ItemType File -Force "bundles/Rusty's App_1.2.3_x64_en-US.msi" | Out-Null
    $env:VERIFY_STATUS = '2'
    Expect-Failure $verify 'Authenticode verification failed'
    $env:VERIFY_STATUS = '0'
    $verified = [Collections.Generic.List[string]]::new()
    $timestamp = $true
    $signer = 'B' * 40
    Expect-Failure $verify 'configured certificate'
    $signer = $env:CERTUM_THUMBPRINT
    $timestamp = $false
    Expect-Failure $verify 'timestamped signature'
    if (Get-ChildItem release-assets) { throw 'Staged a failed build' }
    $timestamp = $true
    $verified.Clear()
    & $verify
    if ($verified.Count -ne 5 -or $verified[-1] -notlike '*/uninstall.exe' -or
        !(Test-Path 'release-assets/canvaz_1.2.3_x64-setup.exe') -or
        !(Test-Path 'release-assets/canvaz_1.2.3_x64_en-US.msi')) { throw 'Incomplete verification or staging' }
} finally {
    Pop-Location
    Remove-Item -Recurse -Force -LiteralPath $env:RUNNER_TEMP
}
