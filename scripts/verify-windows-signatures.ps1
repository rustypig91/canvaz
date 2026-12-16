# Run on an ephemeral Windows runner with no access to the signing environment.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Assert-Signed([string]$Path) {
    & $signTool verify /pa /all /tw $Path
    # SignTool returns 2 for warnings, including a missing timestamp.
    if ($LASTEXITCODE -ne 0) { throw "Authenticode verification failed for $Path" }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
        $signature.SignerCertificate.Thumbprint -ne $env:CERTUM_THUMBPRINT) {
        throw "Expected a timestamped signature from the configured certificate on $Path"
    }
    Write-Host "Verified $Path"
}

function Find-One([string]$Directory, [string]$Filter) {
    $files = @(Get-ChildItem -LiteralPath $Directory -Recurse -File -Filter $Filter)
    if ($files.Count -ne 1) { throw "Expected exactly one $Filter in $Directory" }
    return $files[0].FullName
}

$sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
$signTool = Get-ChildItem "$sdk\10.*\x64\signtool.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending |
    Select-Object -First 1 -ExpandProperty FullName
if (!$signTool) { throw 'Windows SDK SignTool is required' }
if ($env:CERTUM_THUMBPRINT -notmatch '^[0-9a-f]{40}$' -or $env:CANVAZ_VERSION -notmatch '^v\d+\.\d+\.\d+$') {
    throw 'Missing or invalid release version or signer thumbprint'
}

$version = $env:CANVAZ_VERSION.Substring(1)
$setup = Find-One bundles "*_${version}_x64-setup.exe"
$msi = Find-One bundles "*_${version}_x64_en-US.msi"
Assert-Signed $setup
Assert-Signed $msi

# Tauri restores the unsigned executable after each package. Inspect the
# copies in the two installers, which have different bundle type markers.
$layout = Join-Path $env:RUNNER_TEMP 'canvaz-msi'
$process = Start-Process msiexec.exe -ArgumentList "/a `"$msi`" /qn TARGETDIR=`"$layout`"" -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "MSI extraction failed ($($process.ExitCode))" }
Assert-Signed (Find-One $layout 'canvaz.exe')

$process = Start-Process $setup -ArgumentList '/S /CurrentUser' -Wait -PassThru
if ($process.ExitCode -ne 0) { throw "NSIS installation failed ($($process.ExitCode))" }
$product = (Get-Content -Raw src-tauri/tauri.conf.json | ConvertFrom-Json).productName
$key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$product"
$installed = (Get-ItemPropertyValue -LiteralPath $key -Name InstallLocation).Trim('"')
Assert-Signed (Join-Path $installed 'canvaz.exe')
Assert-Signed (Join-Path $installed 'uninstall.exe')

# Preserve the exact suffixes recognized by already installed updaters.
if (Get-ChildItem -LiteralPath release-assets -Recurse -File | Where-Object Extension -In '.exe', '.msi') {
    throw 'Unexpected Windows executable or installer in other release artifacts'
}
Copy-Item -LiteralPath $setup -Destination "release-assets/canvaz_${version}_x64-setup.exe"
Copy-Item -LiteralPath $msi -Destination "release-assets/canvaz_${version}_x64_en-US.msi"
