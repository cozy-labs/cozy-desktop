# PROBE: run CouchDB and cozy-stack directly on Windows, without Docker.
$clock = [Diagnostics.Stopwatch]::StartNew()
function Step($message) { Write-Host "PROBE [$([int]$clock.Elapsed.TotalSeconds)s] $message" }

$couchdbVersion = '3.5.3'
$couchdbUrl = 'http://admin:password@127.0.0.1:5984'
$logs = 'stack.log', 'stack.err'

function Fail($message) {
    Step "FAILED $message"
    foreach ($log in $logs) {
        if (Test-Path $log) { Write-Host "--- $log"; Get-Content $log -Tail 60 }
    }
    throw $message
}

function Wait-Until($seconds, [scriptblock]$test) {
    $limit = $clock.Elapsed.TotalSeconds + $seconds
    while ($clock.Elapsed.TotalSeconds -lt $limit) {
        if (& $test) { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

Add-Content -Path "$env:windir\System32\drivers\etc\hosts" `
    -Value "`n127.0.0.1 cozy.localhost peer.localhost"

# Download CouchDB while cozy-stack is being built
$msi = Join-Path $env:TEMP 'couchdb.msi'
$download = Start-Process curl.exe -PassThru -NoNewWindow -ArgumentList `
    '-fsSL', '--retry', '5', '-o', $msi, `
    "https://couchdb.neighbourhood.ie/downloads/$couchdbVersion/win/apache-couchdb-$couchdbVersion.msi"
$null = $download.Handle # Needed to read ExitCode later

go version
$tag = (Invoke-RestMethod https://api.github.com/repos/cozy/cozy-stack/releases/latest).tag_name
Step "building cozy-stack $tag"
$env:GOTOOLCHAIN = 'auto'
$env:GOBIN = Join-Path $env:TEMP 'cozy-stack-bin'
go install "github.com/cozy/cozy-stack@$tag"
if ($LASTEXITCODE -ne 0) { Fail 'cozy-stack does not build' }
# cozy-stack crashes on Windows when it looks for its configuration file, so
# every command gets one. The wrapper is the one Git Bash finds first.
$config = Join-Path $env:TEMP 'cozy.yaml'
Set-Content -Path $config -Value 'host: localhost'
$wrappers = Join-Path $env:TEMP 'cozy-stack-wrapper'
$null = New-Item -ItemType Directory -Force $wrappers
$exe = "$env:GOBIN\cozy-stack.exe" -replace '\\', '/'
$configPath = $config -replace '\\', '/'
[IO.File]::WriteAllText("$wrappers\cozy-stack", "#!/bin/sh`nexec `"$exe`" --config `"$configPath`" `"`$@`"`n")
$env:PATH = "$wrappers;$env:GOBIN;$env:PATH"
Step "built $((Get-Item "$env:GOBIN\cozy-stack.exe").Length) bytes"

$download.WaitForExit()
if ($download.ExitCode -ne 0) { Fail "CouchDB download exit=$($download.ExitCode)" }
Step 'CouchDB downloaded'
$install = Start-Process msiexec -Wait -PassThru -ArgumentList `
    '/i', $msi, '/quiet', '/norestart', '/l*', 'couchdb-install.log', `
    'INSTALLSERVICE=1', 'ADMINUSER=admin', 'ADMINPASSWORD=password'
if ($install.ExitCode -ne 0) {
    Get-Content couchdb-install.log -Tail 40
    Fail "CouchDB install exit=$($install.ExitCode)"
}
Step 'CouchDB installed'
if (-not (Wait-Until 60 { curl.exe -fs "$couchdbUrl/_up" })) { Fail 'CouchDB does not answer' }
curl.exe -s -X PUT "$couchdbUrl/_users"
curl.exe -s -X PUT "$couchdbUrl/_replicator"
Step 'CouchDB ready'

# Started through WMI: as a child process, the stack would keep the output of
# this step open and AppVeyor would wait for it until the job times out.
$serve = "`"$env:GOBIN\cozy-stack.exe`" serve --config `"$config`" " +
    "--couchdb-url $couchdbUrl/ --fs-url mem://desktop > stack.log 2> stack.err"

# The stack can stop while initializing its global databases
$ready = $false
foreach ($start in 1..3) {
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine      = "cmd.exe /s /c `"$serve`""
        CurrentDirectory = (Get-Location).Path
    }
    if ($created.ReturnValue -ne 0) { Fail "WMI returned $($created.ReturnValue)" }
    $isRunning = { Get-Process -Id $created.ProcessId -ErrorAction SilentlyContinue }
    $null = Wait-Until 60 { -not (& $isRunning) -or (curl.exe -fs http://127.0.0.1:8080/version) }
    if ((& $isRunning) -and (curl.exe -fs http://127.0.0.1:8080/version)) { $ready = $true; break }
    Step "cozy-stack stopped or silent (start $start)"
}
if (-not $ready) { Fail 'cozy-stack does not start' }
Step 'cozy-stack ready'

cozy-stack.exe --config $config --admin-host 127.0.0.1 instances add --context-name dev `
    --email dev@cozy.io --public-name 'Jane Doe' --passphrase cozy cozy.localhost:8080
if ($LASTEXITCODE -ne 0) { Fail 'instance not created' }

# Git Bash must convert `/dev/null` for the curl of Windows
& "$env:ProgramFiles\Git\bin\bash.exe" ./test/setup.sh
$exit = $LASTEXITCODE
if ($exit -ne 0 -or -not (Test-Path .env.test)) { Fail "setup.sh exit=$exit" }
Step 'RESULT native=yes'
