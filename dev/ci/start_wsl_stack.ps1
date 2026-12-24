# PROBE: build cozy-stack for Linux, then run it in WSL with CouchDB.
$clock = [Diagnostics.Stopwatch]::StartNew()
function Step($message) { Write-Host "PROBE [$([int]$clock.Elapsed.TotalSeconds)s] $message" }

function Show-Log { Get-Content wsl.log -Tail 80 -ErrorAction SilentlyContinue }
function Fail($message) { Step "FAILED $message"; Show-Log; throw $message }

# Started through WMI: AppVeyor waits for the child processes of a step.
function Start-Detached($command) {
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine      = $command
        CurrentDirectory = (Get-Location).Path
    }
    if ($created.ReturnValue -ne 0) { Fail "WMI returned $($created.ReturnValue)" }
    $created.ProcessId
}

# Never let a stuck job last until the limit of an hour
$watchdog = 'Start-Sleep 2400; Stop-Process -Force -Name electron, node, wsl -ErrorAction SilentlyContinue'
Start-Detached "powershell.exe -NoProfile -Command `"$watchdog`"" | Set-Content watchdog.pid

Add-Content -Path "$env:windir\System32\drivers\etc\hosts" `
    -Value "`n127.0.0.1 cozy.localhost peer.localhost"

$tag = (Invoke-RestMethod https://api.github.com/repos/cozy/cozy-stack/releases/latest).tag_name
$binaries = 'C:\cozy-stack-bin'
$binary = "$binaries\cozy-stack-$tag"
$wslBinary = "/mnt/c/cozy-stack-bin/cozy-stack-$tag"
$null = New-Item -ItemType Directory -Force $binaries

# Read below, maybe before WSL has written anything
$null = New-Item -Force wsl.log

# CouchDB is installed while cozy-stack is being built
$wsl = Start-Detached "cmd.exe /s /c `"wsl.exe -u root bash ./dev/ci/wsl_stack.sh $wslBinary > wsl.log 2> wsl.err`""

if (Test-Path "$binary.ready") {
    Step "cozy-stack $tag found in the cache"
} else {
    Step "building cozy-stack $tag"
    # Not the released binary: it refuses calls between two local instances
    $env:GOTOOLCHAIN = 'auto'
    $env:GOOS = 'linux'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    go install "github.com/cozy/cozy-stack@$tag"
    $built = $LASTEXITCODE -eq 0
    Remove-Item Env:GOOS, Env:GOARCH, Env:CGO_ENABLED
    if (-not $built) { Fail 'cozy-stack does not build' }
    Remove-Item "$binaries\*"
    Copy-Item (Join-Path (go env GOPATH) 'bin\linux_amd64\cozy-stack') $binary
    $null = New-Item "$binary.ready"
    Step 'cozy-stack built'
}

$limit = $clock.Elapsed.TotalSeconds + 420
while (-not (Select-String -Quiet -Path wsl.log -Pattern 'WSL \[\d+s\] READY' -ErrorAction SilentlyContinue)) {
    if (-not (Get-Process -Id $wsl -ErrorAction SilentlyContinue)) { Fail 'WSL stopped' }
    if ($clock.Elapsed.TotalSeconds -gt $limit) { Fail 'the stack is not ready in time' }
    Start-Sleep -Seconds 1
}
$log = @(Get-Content wsl.log)
Step "wsl.log has $($log.Count) lines"
$log | Where-Object { $_ -match 'WSL \[\d+s\]' } | ForEach-Object { Write-Host "STEP $_" }

if (-not (Test-Path .env.test)) { Fail '.env.test is missing' }
if (-not (curl.exe -fs http://cozy.localhost:8080/version)) { Fail 'the stack does not answer to Windows' }
Step 'RESULT wsl=yes'
