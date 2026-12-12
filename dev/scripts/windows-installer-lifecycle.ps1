#requires -Version 7.2
<#
.SYNOPSIS
Checks a signed Tabler QA install, installer-led upgrade, and uninstall on disposable Windows.
.DESCRIPTION
Use one clean Windows x64 VM snapshot with WebView2 per format. The fixture inputs match
docs/updates.md. ProfileDatabase is a closed synthetic Tabler AppDb. PreflightOnly verifies
both releases without launching any installer.
#>
[CmdletBinding(DefaultParameterSetName = 'Preflight')]
param(
    [Parameter(Mandatory)][ValidateSet('MSI', 'NSIS')][string]$Format,
    [Parameter(Mandatory)][string]$OldDirectory,
    [Parameter(Mandatory)][string]$NewDirectory,
    [Parameter(Mandatory)][string]$OldConfig,
    [Parameter(Mandatory)][string]$NewConfig,
    [Parameter(Mandatory, ParameterSetName = 'Execute')][string]$ProfileDatabase,
    [Parameter(Mandatory, ParameterSetName = 'Execute')][switch]$DisposableRunner,
    [Parameter(Mandatory, ParameterSetName = 'Preflight')][switch]$PreflightOnly
)

$ErrorActionPreference = 'Stop'
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw 'Use 64-bit PowerShell on Windows.' }
if (!$PreflightOnly -and !$DisposableRunner) { throw 'Specify a run mode.' }

$repoConfig = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../../src-tauri/tauri.conf.json') -Raw |
    ConvertFrom-Json
$extensions = 'sql', 'db', 'sqlite', 'sqlite3'
$hives = 'HKCU:', 'HKLM:'
$msiexec = Join-Path ([Environment]::SystemDirectory) 'msiexec.exe'
$result = [ordered]@{ format = $Format; mode = $PSCmdlet.ParameterSetName; status = 'failed' }

function Read-QaConfig([string]$Path) {
    $file = Get-Item -LiteralPath $Path
    $config = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json
    if ($config.version -notmatch '^\d+\.\d+\.\d+$' -or
        $config.identifier -notmatch '^[\w-]+(?:\.[\w-]+)+$' -or
        $config.identifier -eq $repoConfig.identifier -or
        !$config.productName -or $config.productName -eq $repoConfig.productName -or
        !$config.plugins.updater.pubkey -or $config.plugins.updater.pubkey -eq $repoConfig.plugins.updater.pubkey -or
        $config.bundle.createUpdaterArtifacts -ne $true) {
        throw 'Both overrides must use a private application identity and QA updater signing key.'
    }
    $endpoints = @($config.plugins.updater.endpoints)
    if ($endpoints.Count -ne 1 -or $endpoints[0] -notmatch '^https?://127\.0\.0\.1(?::\d+)?/[^?#]*$') {
        throw 'The QA updater endpoint must be restricted to IPv4 loopback.'
    }
    [pscustomobject]@{ File = $file.FullName; Config = $config }
}

function Test-SignedPackages($Release, [string]$Directory, [string]$Manifest) {
    $path = (Get-Item -LiteralPath $Directory).FullName
    $version = $Release.Config.version
    $verifyArgs = @(
        (Join-Path $PSScriptRoot 'updater-manifest.mjs'), '--dir', $path, '--version', $version,
        '--base-url', 'http://127.0.0.1:8765', '--verify-windows', '--tauri-config', $Release.File,
        '--out', $Manifest
    )
    & $node @verifyArgs | Out-Host
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $Manifest -PathType Leaf)) {
        throw "Signature verification failed for $version."
    }
    $platforms = (Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json).platforms
    $packages = [ordered]@{}
    foreach ($kind in 'msi', 'nsis') {
        $url = $platforms."windows-x86_64-$kind".url
        $name = [Uri]::UnescapeDataString(([Uri]$url).Segments[-1])
        $package = Join-Path $path $name
        $stream = [IO.File]::OpenRead($package)
        try {
            $header = [byte[]]::new(8)
            $length = $stream.Read($header, 0, $header.Length)
            $magic = [Convert]::ToHexString($header)
            if ($length -ne $header.Length -or
                ($kind -eq 'msi' -and $magic -cne 'D0CF11E0A1B11AE1') -or
                ($kind -eq 'nsis' -and !$magic.StartsWith('4D5A'))) {
                throw "$name does not have the expected Windows installer header."
            }
        } finally { $stream.Dispose() }
        $packages[$kind] = [ordered]@{ path = $package; sha256 = (Get-FileHash -LiteralPath $package).Hash }
    }
    [ordered]@{ version = $version; packages = $packages }
}

function Read-RegistryValue([string]$Path, [string]$Name = '') {
    $key = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
    if ($null -ne $key) {
        try { $key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
        finally { $key.Dispose() }
    }
}

function Get-RegistrationSnapshot {
    $snapshot = [ordered]@{}
    foreach ($hive in $hives) {
        $classes = "$hive\Software\Classes"
        foreach ($ext in $extensions) {
            $snapshot["$hive.$ext.default"] = Read-RegistryValue "$classes\.$ext"
            $snapshot["$hive.$ext.openWith"] = Read-RegistryValue "$classes\.$ext\OpenWithProgids" "Tabler.$ext"
            $snapshot["$hive.$ext.command"] = Read-RegistryValue "$classes\Tabler.$ext\shell\open\command"
        }
        $snapshot["$hive.protocol.marker"] = Read-RegistryValue "$classes\tabler" 'URL Protocol'
        $snapshot["$hive.protocol.command"] = Read-RegistryValue "$classes\tabler\shell\open\command"
    }
    foreach ($ext in $extensions) {
        $path = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.$ext\UserChoice"
        $snapshot["userChoice.$ext"] = Read-RegistryValue $path 'ProgId'
    }
    $snapshot
}

function Get-ProductRegistration {
    foreach ($hive in $hives) {
        foreach ($subkey in 'Software', 'Software\WOW6432Node') {
            $path = "$hive\$subkey\Microsoft\Windows\CurrentVersion\Uninstall"
            foreach ($key in Get-ChildItem -LiteralPath $path -ErrorAction SilentlyContinue) {
                try {
                    if ($key.GetValue('DisplayName') -eq $product) {
                        [pscustomobject]@{
                            hive = $hive
                            key = $key.PSChildName
                            version = $key.GetValue('DisplayVersion')
                            windowsInstaller = $key.GetValue('WindowsInstaller', 0)
                            installLocation = ([string]$key.GetValue('InstallLocation')).Trim('"')
                            uninstallString = $key.GetValue('UninstallString')
                        }
                    }
                } finally { $key.Dispose() }
            }
        }
    }
}

function Invoke-Installer([string]$File, [string[]]$Arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new($File)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $process = [Diagnostics.Process]::Start($info)
    try {
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            throw "$([IO.Path]::GetFileName($File)) exited $($process.ExitCode). See $scratch."
        }
    } finally { $process.Dispose() }
}

function Install-Release($Release, [string]$Stage) {
    $package = $Release.packages[$Format.ToLowerInvariant()]
    if ((Get-FileHash -LiteralPath $package.path).Hash -ne $package.sha256) {
        throw 'Installer bytes changed since verification.'
    }
    if ($Format -eq 'MSI') {
        Invoke-Installer $msiexec @('/i', $package.path, '/qn', '/norestart', '/l*v', (Join-Path $scratch "$Stage.log"))
    } elseif ($Stage -eq 'upgrade') {
        Invoke-Installer $package.path @('/S', '/UPDATE')
    } else {
        Invoke-Installer $package.path @('/S')
    }
}

function Resolve-InstalledPath([string]$Path) {
    if (![IO.Path]::IsPathFullyQualified($Path) -or !(Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "The installed executable is missing: $Path"
    }
    # WiX uses the short form of the executable path in the protocol command.
    if (!('TablerInstallerQa.NativePaths' -as [type])) {
        Add-Type -Namespace TablerInstallerQa -Name NativePaths -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern uint GetLongPathName(string path, System.Text.StringBuilder buffer, uint capacity);
'@
    }
    $buffer = [Text.StringBuilder]::new(32768)
    $length = [TablerInstallerQa.NativePaths]::GetLongPathName($Path, $buffer, $buffer.Capacity)
    if (!$length -or $length -ge $buffer.Capacity) { throw "Cannot resolve the executable path: $Path" }
    $buffer.ToString()
}

function Confirm-Installed([string]$Version) {
    $rows = @(Get-ProductRegistration)
    if ($rows.Count -ne 1 -or $rows[0].hive -ne $installerHive -or $rows[0].version -ne $Version -or
        (($rows[0].windowsInstaller -eq 1) -ne ($Format -eq 'MSI'))) {
        throw "Expected one $Format $Version uninstall registration."
    }
    $snapshot = Get-RegistrationSnapshot
    if ($snapshot["$installerHive.sql.command"] -notmatch '^"([^"]+\\tabler\.exe)" "%1"$') {
        throw 'The SQL Open With registration does not point to Tabler with a quoted argument.'
    }
    $registeredExe = $Matches[1]
    $exe = Resolve-InstalledPath $registeredExe
    if ($rows[0].installLocation -and
        $exe -ne (Resolve-InstalledPath (Join-Path $rows[0].installLocation 'tabler.exe'))) {
        throw 'Open With and the installer registration disagree on the executable location.'
    }
    foreach ($ext in $extensions) {
        if ($null -eq $snapshot["$installerHive.$ext.openWith"] -or
            $snapshot["$installerHive.$ext.openWith"] -cne '' -or
            $snapshot["$installerHive.$ext.command"] -cne ('"{0}" "%1"' -f $registeredExe)) {
            throw "Open With registration is wrong for .$ext."
        }
        foreach ($hive in $hives) {
            if ($snapshot["$hive.$ext.default"] -cne $baseline["$hive.$ext.default"]) {
                throw "The .$ext default handler changed."
            }
        }
        if ($snapshot["userChoice.$ext"] -cne $baseline["userChoice.$ext"]) { throw "The .$ext user choice changed." }
    }
    if ($null -eq $snapshot["$installerHive.protocol.marker"] -or
        $snapshot["$installerHive.protocol.command"] -notmatch '^"([^"]+\\tabler\.exe)" "%1"$' -or
        (Resolve-InstalledPath $Matches[1]) -ne $exe) {
        throw 'The tabler:// protocol registration is wrong.'
    }
    [ordered]@{
        version = $Version
        registrationKey = $rows[0].key
        executable = $exe
        sha256 = (Get-FileHash -LiteralPath $exe).Hash
        associations = $snapshot
    }
}

function Uninstall-QaProduct {
    $rows = @(Get-ProductRegistration)
    if ($rows.Count -eq 0) { return }
    if ($rows.Count -ne 1 -or $rows[0].hive -ne $installerHive -or $rows[0].version -notin $versions) {
        throw 'Cannot identify exactly one QA product to uninstall. Restore the clean VM snapshot.'
    }
    $row = $rows[0]
    if ($Format -eq 'MSI') {
        $code = [guid]::Empty
        if ($row.windowsInstaller -ne 1 -or ![guid]::TryParseExact($row.key, 'B', [ref]$code)) {
            throw 'The MSI uninstall registration has no valid product code.'
        }
        Invoke-Installer $msiexec @('/x', $row.key, '/qn', '/norestart', '/l*v', (Join-Path $scratch 'uninstall.log'))
    } else {
        if ($row.windowsInstaller -eq 1 -or $row.uninstallString -notmatch '^"([^"]+\\uninstall\.exe)"$') {
            throw 'The NSIS registration has no recognized uninstaller.'
        }
        $uninstaller = $Matches[1]
        $location = $row.installLocation
        if (!$location -and $result.installed) { $location = Split-Path -Parent $result.installed.executable }
        if (!$location -or ![IO.Path]::IsPathFullyQualified($location) -or
            $uninstaller -ne (Join-Path $location 'uninstall.exe')) {
            throw 'Cannot confirm the NSIS uninstaller location. Restore the clean VM snapshot.'
        }
        Invoke-Installer $uninstaller @('/S')
    }
}

function Confirm-Uninstalled {
    # A silent NSIS uninstaller can finish its association hooks in a copied process.
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    $before = $baseline | ConvertTo-Json -Compress
    do {
        $result.after = Get-RegistrationSnapshot
        if (!@(Get-ProductRegistration).Count -and
            (!$result.installed -or !(Test-Path -LiteralPath $result.installed.executable)) -and
            ($result.after | ConvertTo-Json -Compress) -ceq $before) {
            return
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Uninstall did not return the product or file associations to baseline. Restore the clean VM snapshot.'
}

$old = Read-QaConfig $OldConfig
$new = Read-QaConfig $NewConfig
$product = $old.Config.productName
$versions = @($old.Config.version, $new.Config.version)
if ([version]$versions[0] -ge [version]$versions[1] -or $product -cne $new.Config.productName -or
    $old.Config.identifier -cne $new.Config.identifier -or
    $old.Config.plugins.updater.pubkey -cne $new.Config.plugins.updater.pubkey -or
    $old.Config.plugins.updater.endpoints[0] -cne $new.Config.plugins.updater.endpoints[0]) {
    throw 'Use ascending fixture versions with matching application identity, signing key, and endpoint.'
}
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('tabler-installer-lifecycle-' + [guid]::NewGuid())
[void][IO.Directory]::CreateDirectory($scratch)
$receipt = Join-Path $scratch 'result.json'
Write-Host "QA receipts and installer logs: $scratch"

try {
    $previousSigned = $env:TABLER_UPDATER_SIGNED
    try {
        $env:TABLER_UPDATER_SIGNED = 'true'
        $result.old = Test-SignedPackages $old $OldDirectory (Join-Path $scratch 'old.latest.json')
        $result.new = Test-SignedPackages $new $NewDirectory (Join-Path $scratch 'new.latest.json')
    } finally { $env:TABLER_UPDATER_SIGNED = $previousSigned }
    if ($PreflightOnly) {
        $result.status = 'verified'
        return
    }

    if ($Format -eq 'MSI') {
        $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
        if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'MSI requires an elevated disposable runner.'
        }
    }
    $webViewKey = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    $webViewVersion = @(
        Read-RegistryValue "HKLM:\Software\WOW6432Node\$webViewKey" 'pv'
        Read-RegistryValue "HKLM:\Software\$webViewKey" 'pv'
        Read-RegistryValue "HKCU:\Software\$webViewKey" 'pv'
    ) | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' -and $_ -ne '0.0.0.0' } | Select-Object -First 1
    if (!$webViewVersion) { throw 'Use a disposable runner with WebView2 already installed.' }
    $result.webViewVersion = $webViewVersion
    $installerHive = if ($Format -eq 'MSI') { 'HKLM:' } else { 'HKCU:' }
    $baseline = Get-RegistrationSnapshot
    $result.before = $baseline
    if (@(Get-ProductRegistration).Count -or (Get-Process -Name tabler -ErrorAction SilentlyContinue)) {
        throw 'The QA product already exists or Tabler is running. Start from a clean snapshot.'
    }
    foreach ($key in $baseline.Keys) {
        if ($null -ne $baseline[$key] -and $key -match '\.(openWith|command|marker)$') {
            throw 'The snapshot already contains the shared Tabler handlers.'
        }
    }
    $profileRoot = Join-Path $env:APPDATA $old.Config.identifier
    if (Test-Path -LiteralPath $profileRoot) { throw 'The fixture App Data directory already exists.' }
    $profile = Get-Item -LiteralPath $ProfileDatabase
    if ($profile.PSIsContainer -or (Test-Path -LiteralPath "$($profile.FullName)-wal") -or
        (Test-Path -LiteralPath "$($profile.FullName)-shm")) {
        throw 'Use a closed synthetic Tabler AppDb without WAL or SHM files.'
    }
    $profileHash = (Get-FileHash -LiteralPath $profile.FullName).Hash
    $profilePath = Join-Path $profileRoot 'tabler.sqlite'
    $result.profileSha256 = $profileHash

    try {
        Install-Release $result.old 'install'
        $result.installed = Confirm-Installed $versions[0]
        [void][IO.Directory]::CreateDirectory($profileRoot)
        [IO.File]::Copy($profile.FullName, $profilePath)
        Install-Release $result.new 'upgrade'
        $result.upgraded = Confirm-Installed $versions[1]
        if ($result.installed.executable -cne $result.upgraded.executable -or
            $result.installed.sha256 -eq $result.upgraded.sha256 -or
            (Get-FileHash -LiteralPath $profilePath).Hash -ne $profileHash) {
            throw 'Upgrade changed the installation path or profile, or did not replace the executable.'
        }
    } finally {
        try {
            Uninstall-QaProduct
            Confirm-Uninstalled
        } catch {
            $result.cleanupError = $_.Exception.Message
            $result.after = Get-RegistrationSnapshot
        }
    }
    if ($result.cleanupError) { throw $result.cleanupError }
    $result.status = 'passed'
} catch {
    $result.error = $_.Exception.Message
    throw
} finally {
    $result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $receipt -Encoding utf8
    Write-Host "$($result.status): $receipt"
}
