# Installs VRCX Headless Agent for the current user on Windows: copies the
# extracted distribution to %LOCALAPPDATA%\VRCX Agent, creates Start Menu
# and Startup shortcuts, registers the vrcx:// URI handler and starts the
# agent hidden. Uninstall by removing the folder and the HKCU registry keys
# listed at the end of this file.
param(
    [string]$Source = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = 'Stop'
$Target = Join-Path $env:LOCALAPPDATA 'VRCX Agent'
$Launcher = Join-Path $Target 'bin\vrcx-agent.cmd'
$PowershellLauncher = Join-Path $Target 'bin\vrcx-agent-hidden.vbs'

if (Test-Path $Target) { Remove-Item -Recurse -Force $Target }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Target) | Out-Null
Copy-Item -Recurse -Force $Source $Target

$vbs = @"
Set shell = CreateObject("WScript.Shell")
shell.Run """$Launcher"" --no-open", 0, False
"@
Set-Content -Encoding ASCII -Path $PowershellLauncher -Value $vbs

$StartMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$Startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
New-Item -ItemType Directory -Force -Path $StartMenu, $Startup | Out-Null
$ws = New-Object -ComObject WScript.Shell
$shortcut = $ws.CreateShortcut((Join-Path $StartMenu 'VRCX Headless Agent.lnk'))
$shortcut.TargetPath = 'wscript.exe'
$shortcut.Arguments = "`"$PowershellLauncher`""
$shortcut.WorkingDirectory = $Target
$shortcut.IconLocation = (Join-Path $Target 'vrcx\images\VRCX.ico')
$shortcut.Save()
$startupShortcut = $ws.CreateShortcut((Join-Path $Startup 'VRCX Headless Agent.lnk'))
$startupShortcut.TargetPath = 'wscript.exe'
$startupShortcut.Arguments = "`"$PowershellLauncher`""
$startupShortcut.WorkingDirectory = $Target
$startupShortcut.Save()

$protocol = 'HKCU:\Software\Classes\vrcx'
New-Item -Force -Path $protocol | Out-Null
Set-ItemProperty -Path $protocol -Name '(default)' -Value 'URL:VRCX Protocol'
Set-ItemProperty -Path $protocol -Name 'URL Protocol' -Value ''
New-Item -Force -Path "$protocol\shell\open\command" | Out-Null
Set-ItemProperty -Path "$protocol\shell\open\command" -Name '(default)' -Value "`"$Launcher`" `"%1`""

$run = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
Set-ItemProperty -Path $run -Name 'VRCXHeadlessAgent' -Value "wscript.exe `"$PowershellLauncher`""

Start-Process -WindowStyle Hidden -FilePath 'wscript.exe' -ArgumentList "`"$PowershellLauncher`""
Write-Host "Installed VRCX Headless Agent to $Target"
