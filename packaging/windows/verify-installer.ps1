<#
.SYNOPSIS
  Verifies the VRCX-Headless Windows installer on a clean CI user.

.DESCRIPTION
  Installs the NSIS release installer silently, checks the installed app and
  Apps & features metadata, Start menu shortcut, then uninstalls and checks
  that the installed files and registry entries are gone while %APPDATA%\VRCX
  and %APPDATA%\VRCX-Headless user data are preserved.

  It refuses to run when VRCX-Headless is already installed so it cannot
  overwrite a developer's installation.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Installer,

    [Parameter(Mandatory = $true)]
    [string]$Version
)

$ErrorActionPreference = 'Stop'

function Assert {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "ASSERT FAILED: $Message" }
    Write-Host "PASS: $Message"
}

function Get-Sha256 {
    param([string]$Path)
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function New-Sentinel {
    param([string]$Directory)
    $createdDir = -not (Test-Path -LiteralPath $Directory)
    New-Item -ItemType Directory -Force -Path $Directory | Out-Null
    $path = Join-Path $Directory ("verify-installer-" + [guid]::NewGuid().ToString('N') + '.sentinel')
    Set-Content -LiteralPath $path -Value 'keep me' -Encoding ascii
    return [pscustomobject]@{
        Directory  = $Directory
        CreatedDir = $createdDir
        Path       = $path
        Hash       = (Get-Sha256 $path)
    }
}

function Get-UninstallerPath {
    param([string]$Command)
    if ($Command -match '^\s*"([^"]+)"') { return $Matches[1] }
    if ($Command -match '^\s*(\S+)') { return $Matches[1] }
    throw "Cannot parse uninstaller path from: $Command"
}

$productCode = '36273892-28a2-545b-bd3a-2c5dd5016ebc'
$arpKeys = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$productCode",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$productCode",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\$productCode"
)
$defaultInstallDir = Join-Path $env:LOCALAPPDATA 'Programs\VRCX-Headless'
$startLnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'VRCX Headless.lnk'
$shell = New-Object -ComObject WScript.Shell

function Get-ArpKeyPath {
    $found = @($arpKeys | Where-Object { Test-Path -LiteralPath $_ })
    if ($found.Count -gt 1) { throw "Multiple VRCX Headless ARP entries found: $($found -join ', ')" }
    if ($found.Count -eq 1) { return $found[0] }
    return $null
}

Assert (Test-Path -LiteralPath $Installer) "installer exists: $Installer"
$existingArp = Get-ArpKeyPath
if ($existingArp) { throw "VRCX-Headless is already installed ($existingArp); uninstall it before verifying the installer." }
if (Test-Path -LiteralPath (Join-Path $defaultInstallDir 'VRCX Headless.exe')) {
    throw 'VRCX-Headless install directory already exists; remove the existing install before verifying the installer.'
}
if (Test-Path -LiteralPath $startLnk) { throw 'VRCX Headless Start menu shortcut already exists; remove the existing install before verifying the installer.' }
if (@(Get-Process | Where-Object { $_.Name -match '^VRCX' } | Select-Object -First 1).Count -gt 0) {
    throw 'A VRCX process is already running; close it before verifying the installer.'
}

$sentinelList = @(
    (New-Sentinel (Join-Path $env:APPDATA 'VRCX')),
    (New-Sentinel (Join-Path $env:APPDATA 'VRCX-Headless'))
)

$logDir = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }
$installAttempted = $false
$installDir = $null
$uninst = $null

try {
    $installAttempted = $true
    $p = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru
    Assert ($p.ExitCode -eq 0) "silent install exit code 0 (got $($p.ExitCode))"

    $arpKey = Get-ArpKeyPath
    Assert ($null -ne $arpKey) 'Apps & features entry exists'
    $arp = Get-ItemProperty -Path $arpKey
    Assert ($arp.DisplayName -eq "VRCX Headless $Version") "DisplayName is VRCX Headless $Version (got $($arp.DisplayName))"
    Assert ($arp.DisplayVersion -eq $Version) "DisplayVersion is $Version (got $($arp.DisplayVersion))"
    Assert ($arp.Publisher -eq 'VRCX Team') "Publisher is VRCX Team (got $($arp.Publisher))"
    Assert ($arp.PSChildName -eq $productCode) 'ARP product code matches the winget manifest'

    $uninst = Get-UninstallerPath $arp.UninstallString
    Assert (Test-Path -LiteralPath $uninst) 'uninstaller installed'
    $installDir = Split-Path -Parent $uninst
    $mainExe = Join-Path $installDir 'VRCX Headless.exe'
    Assert (Test-Path -LiteralPath $mainExe) 'VRCX Headless.exe installed'
    $info = (Get-Item -LiteralPath $mainExe).VersionInfo
    Assert ($info.FileVersion -eq $Version) "installed exe FileVersion is $Version (got $($info.FileVersion))"
    Assert ($info.ProductName -eq 'VRCX Headless') "installed exe ProductName is VRCX Headless (got $($info.ProductName))"
    Assert ((Get-Item -LiteralPath $mainExe).Length -gt 50MB) 'installed exe looks like a full Electron build'
    Assert (@(Get-ChildItem -LiteralPath $installDir -Recurse -File -ErrorAction SilentlyContinue).Count -gt 100) 'installed tree contains the Electron app files'
    Assert (Test-Path -LiteralPath $startLnk) 'Start menu shortcut installed'
    Assert ($shell.CreateShortcut($startLnk).TargetPath -eq $mainExe) 'Start menu shortcut targets the installed exe'
    Assert (@(Get-Process | Where-Object { $_.Name -match '^VRCX' } | Select-Object -First 1).Count -eq 0) 'silent install did not launch the app'
    foreach ($s in $sentinelList) {
        Assert (Test-Path -LiteralPath $s.Path) "user data location preserved: $($s.Directory)"
        Assert ((Get-Sha256 $s.Path) -eq $s.Hash) "user data unchanged: $($s.Directory)"
    }

    $p = Start-Process -FilePath $uninst -ArgumentList '/currentuser', '/S' -Wait -PassThru
    Assert ($p.ExitCode -eq 0) "silent uninstall launcher exit code 0 (got $($p.ExitCode))"
    Start-Sleep -Seconds 2

    Assert ($null -eq (Get-ArpKeyPath)) 'Apps & features entry removed by uninstall'
    $leftovers = @(Get-ChildItem -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue)
    Assert ($leftovers.Count -eq 0) 'installed files removed by uninstall'
    Assert (-not (Test-Path -LiteralPath $startLnk)) 'Start menu shortcut removed by uninstall'
    Assert (@(Get-Process | Where-Object { $_.Name -match '^VRCX' } | Select-Object -First 1).Count -eq 0) 'uninstall left no VRCX processes'
    foreach ($s in $sentinelList) {
        Assert (Test-Path -LiteralPath $s.Path) "user data location preserved after uninstall: $($s.Directory)"
        Assert ((Get-Sha256 $s.Path) -eq $s.Hash) "user data unchanged after uninstall: $($s.Directory)"
    }
    Write-Host "VRCX-Headless $Version installer verified."
} finally {
    if ($installAttempted) {
        $arpKey = Get-ArpKeyPath
        if ($arpKey) {
            try {
                $arp = Get-ItemProperty -Path $arpKey
                if (-not $uninst) { $uninst = Get-UninstallerPath $arp.UninstallString }
                if ($uninst -and (Test-Path -LiteralPath $uninst)) {
                    Start-Process -FilePath $uninst -ArgumentList '/currentuser', '/S' -Wait | Out-Null
                    Start-Sleep -Seconds 2
                }
            } catch {
                Write-Warning "Cleanup uninstall failed: $($_.Exception.Message)"
            }
            foreach ($key in $arpKeys) {
                if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse -Force -ErrorAction SilentlyContinue }
            }
        }
        Get-Process | Where-Object { $_.Name -match '^VRCX' } | Stop-Process -Force -ErrorAction SilentlyContinue
        if (-not $installDir) { $installDir = $defaultInstallDir }
        if (Test-Path -LiteralPath $installDir) { Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $startLnk) { Remove-Item -LiteralPath $startLnk -Force -ErrorAction SilentlyContinue }
    }
    foreach ($s in $sentinelList) {
        if ($s -and (Test-Path -LiteralPath $s.Path)) { Remove-Item -LiteralPath $s.Path -Force -ErrorAction SilentlyContinue }
        if ($s.CreatedDir -and (Test-Path -LiteralPath $s.Directory) -and -not (Get-ChildItem -LiteralPath $s.Directory -Force -ErrorAction SilentlyContinue)) {
            Remove-Item -LiteralPath $s.Directory -Force -ErrorAction SilentlyContinue
        }
    }
}
