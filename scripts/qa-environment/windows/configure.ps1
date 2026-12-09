# Run by start.sh over ssh at each start of the VM (QA_PLATFORM=windows): the instances of the Cozy Stack named in the
# hosts file (10.0.2.100, what the restricted network of the VM forwards to the stack), Twake Desktop unpacked in
# C:\qa\twake-desktop, the accounts written down for the agent, then Windows-MCP and Twake Desktop started in the
# interactive session (ssh runs in another one, which shows nothing). The app is not connected yet: the onboarding is
# the first journey.
param([Parameter(Mandatory)][string]$Hosts, [Parameter(Mandatory)][int]$Port, [string]$Users = "alice bob charlie",
      [Parameter(Mandatory)][string]$McpKey)
$ErrorActionPreference = "Stop"
$hostsFile = "C:\Windows\System32\drivers\etc\hosts"
$line = "10.0.2.100 $Hosts"
if (-not (Select-String -Path $hostsFile -Pattern "cozy.test" -Quiet)) { Add-Content -Path $hostsFile -Value $line -Encoding ascii }
Write-Output "hosts: $line"

Write-Output "Twake Desktop: C:\qa\twake-desktop"
Remove-Item -Recurse -Force C:\qa\twake-desktop, C:\qa\win-unpacked -ErrorAction SilentlyContinue
tar -xzf C:\qa\twake-desktop.tgz -C C:\qa
if ($LASTEXITCODE -ne 0) { throw "tar: exit $LASTEXITCODE" }
Rename-Item C:\qa\win-unpacked twake-desktop
Remove-Item C:\qa\twake-desktop.tgz

$accounts = ($Users -split " " | ForEach-Object { "  http://$_.cozy.test:$Port  password: ${_}1234" }) -join "`r`n"
@"
Twake QA: the Cozy Stack of Twake Drive, reachable from this VM only (no internet)

Accounts (the address to give to Twake Desktop, and the password):
$accounts

Twake Desktop: C:\qa\twake-desktop\Twake Desktop.exe
Its synchronized folder (by default): C:\Users\Administrator\Twake
Its configuration and logs: C:\Users\Administrator\.twake-desktop (logs.txt)
"@ | Set-Content -Encoding utf8 C:\qa\TWAKE-ACCOUNTS.txt
Write-Output "settings: C:\qa\TWAKE-ACCOUNTS.txt"

# Windows-MCP in the session of the desktop (its scheduled task runs there, /it), reachable through the VM's network,
# with the key of this start (start.sh gives it, twake-qa sends it as a bearer token)
$mcp = (Get-ChildItem "C:\Users\Administrator\.local\bin\windows-mcp.exe").FullName
@"
@echo off
rem the scheduled task opens a console on the desktop: run again without one (conhost --headless), and close it
if not "%1"=="hidden" (start "" conhost.exe --headless "%~f0" hidden & exit /b)
rem the screen and Twake Desktop, from this session (desktop-twake-desktop.ps1)
powershell -NoProfile -ExecutionPolicy Bypass -File C:\qa\desktop-twake-desktop.ps1
set ANONYMIZED_TELEMETRY=false
set POSTHOG_API_KEY=
"$mcp" serve --transport streamable-http --host 0.0.0.0 --port 8000 --auth-key $McpKey --exclude-tools Scrape,PowerShell,Registry,Notification > C:\qa\mcp.log 2>&1
"@ | Set-Content -Encoding ascii C:\qa\mcp.cmd
New-Item -Force "HKCU:\Console\%%Startup" | Out-Null
foreach ($n in "DelegationConsole", "DelegationTerminal") {
  Set-ItemProperty "HKCU:\Console\%%Startup" $n "{B23D10C0-E52E-411E-9D5B-C09FDF709C7D}"
}
Get-Process windows-mcp -ErrorAction SilentlyContinue | Stop-Process -Force
schtasks /run /tn "windows-mcp" | Out-Null
for ($i = 0; $i -lt 60 -and -not (Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 2 }
$listening = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
Write-Output ("Windows-MCP: " + $(if ($listening) { "listening on 8000" } else { "not listening (C:\qa\mcp.log)" }))
$app = Get-Process "Twake Desktop" -ErrorAction SilentlyContinue
Write-Output ("Twake Desktop: " + $(if ($app) { "started" } else { "not started (C:\qa\desktop.log)" }))
