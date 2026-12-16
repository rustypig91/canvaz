# Tauri calls this for each patched app, the NSIS uninstaller and both installers.
# The uninstaller can have a temporary filename and a different working directory.
param([Parameter(Mandatory)][string]$Path)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Tauri also offers third-party NSIS plugins and WiX extensions for signing.
# Leave their original signatures and publisher identity alone.
if ([IO.Path]::GetExtension($Path) -eq '.dll') { return }

$jar = Join-Path $env:RUNNER_TEMP jsign.jar
$env:JSIGN_STOREPASS = "$env:CERTUM_EMAIL|$env:CERTUM_TOTP_SECRET"
try {
    & java -jar $jar --storetype CERTUMCLOUD --storepass env:JSIGN_STOREPASS `
        --alias $env:CERTUM_THUMBPRINT --alg SHA-256 `
        --tsmode RFC3161 --tsaurl http://time.certum.pl $Path
    if ($LASTEXITCODE -ne 0) { throw "Jsign failed for $Path (exit $LASTEXITCODE)" }
} finally {
    Remove-Item Env:JSIGN_STOREPASS
}
