# Run by build.sh over ssh in a throw-away overlay of the golden disk of the Windows VM, with the internet: compiles
# the native modules of Twake Desktop that ship no prebuilt binary for Windows, against the headers of Electron.
# Installs what it needs for this build only (the overlay is thrown away): Node (zip), the Build Tools of Visual Studio
# (C++, Windows SDK); Python comes with the golden disk (Windows-MCP). Reads C:\qa\natives\src.tgz (the modules and
# the packages their binding.gyp includes, as in node_modules), writes C:\qa\natives\natives.tgz (their build\Release).
param([Parameter(Mandatory)][string]$NodeVersion, [Parameter(Mandatory)][string]$ElectronVersion,
      [Parameter(Mandatory)][string]$Modules)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$work = "C:\qa\natives"
Set-Location $work
function Step($m) { Write-Output "==> $(Get-Date -Format HH:mm:ss) $m" }

Step "Node $NodeVersion"
$node = "$work\node-$NodeVersion-win-x64"
Invoke-WebRequest "https://nodejs.org/dist/$NodeVersion/node-$NodeVersion-win-x64.zip" -OutFile "$work\node.zip"
Expand-Archive "$work\node.zip" -DestinationPath $work -Force
$env:Path = "$node;$env:Path"

Step "Build Tools of Visual Studio (C++, Windows SDK): about 20 minutes"
Invoke-WebRequest "https://aka.ms/vs/17/release/vs_BuildTools.exe" -OutFile "$work\vs_BuildTools.exe"
$p = Start-Process -Wait -PassThru "$work\vs_BuildTools.exe" -ArgumentList "--quiet", "--wait", "--norestart", "--nocache",
  "--installPath", "C:\BuildTools", "--add", "Microsoft.VisualStudio.Workload.VCTools", "--includeRecommended"
# 3010: installed, a reboot is advised (not needed to compile)
if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "Build Tools: exit $($p.ExitCode)" }

Step "Sources"
cmd /c "tar -xzf `"$work\src.tgz`" -C `"$work`" 2>&1"
if ($LASTEXITCODE -ne 0) { throw "tar: exit $LASTEXITCODE" }

$gyp = "$node\node_modules\npm\node_modules\node-gyp\bin\node-gyp.js"
$env:npm_config_msvs_version = "2022"
$outputs = @()
foreach ($m in $Modules -split " ") {
  Step "$m for Electron $ElectronVersion"
  Push-Location "$work\node_modules\$m"
  # through cmd: node-gyp writes its progress on stderr, which PowerShell 5 would raise as an error
  $out = cmd /c "`"$node\node.exe`" `"$gyp`" rebuild --release --target=$ElectronVersion --arch=x64 --dist-url=https://electronjs.org/headers 2>&1"
  $code = $LASTEXITCODE
  $out | Select-Object -Last 15 | ForEach-Object { "    $_" }
  if ($code -ne 0) { throw "node-gyp $m`: exit $code" }
  Pop-Location
  $built = Get-ChildItem "$work\node_modules\$m\build\Release\*.node"
  if (-not $built) { throw "$m`: no .node built" }
  $outputs += $built | ForEach-Object { "node_modules/$m/build/Release/$($_.Name)" }
}

Step "natives.tgz: $($outputs -join ', ')"
cmd /c "tar -czf `"$work\natives.tgz`" -C `"$work`" $($outputs -join ' ') 2>&1"
if ($LASTEXITCODE -ne 0) { throw "tar: exit $LASTEXITCODE" }
Step "Done"
