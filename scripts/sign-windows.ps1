# Tauri calls this for each patched app, the NSIS uninstaller and both installers.
# The uninstaller can have a temporary filename and a different working directory.
param([Parameter(Mandatory)][string]$Path)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Tauri also offers third-party NSIS plugins and WiX extensions for signing.
# Leave their original signatures and publisher identity alone.
if ([IO.Path]::GetExtension($Path) -eq '.dll') { return }

if ($env:CERTUM_EMAIL -or $env:CERTUM_TOTP_SECRET -or $env:JSIGN_STOREPASS) {
    throw 'Unexpected signing credentials in the packaging environment'
}
$cache = Join-Path $env:RUNNER_TEMP 'canvaz-jsign'
if (!(Test-Path -LiteralPath $cache -PathType Container)) { throw 'Missing signing session' }
$jar = Join-Path $env:RUNNER_TEMP jsign.jar
# Public placeholder for the session created by CertumLogin.java. The invalid
# seed makes a cache miss fail closed instead of attempting another login.
& java "-Djsign.cachedir=$cache" -jar $jar --storetype CERTUMCLOUD --storepass 'canvaz-session|!' `
    --alias $env:CERTUM_THUMBPRINT --alg SHA-256 `
    --tsmode RFC3161 --tsaurl http://time.certum.pl $Path
if ($LASTEXITCODE -ne 0) { throw "Jsign failed for $Path (exit $LASTEXITCODE)" }
