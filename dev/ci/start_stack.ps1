# Start the test cozy-stack on AppVeyor and generate `.env.test`.
#
# Failures are thrown (not exited): AppVeyor fails a pwsh step on an uncaught
# exception.

# Windows does not resolve the subdomains of localhost by itself
Add-Content -Path "$env:windir\System32\drivers\etc\hosts" `
    -Value "`n127.0.0.1 cozy.localhost peer.localhost"

# `docker-switch-linux` runs Windows PowerShell, which fails to load its own
# modules with the module path of PowerShell Core. The repository could then not
# be mounted in the container.
$modulePath = $env:PSModulePath
Remove-Item Env:PSModulePath
docker-switch-linux
$env:PSModulePath = $modulePath

$limit = (Get-Date).AddMinutes(5)
while ((docker version -f '{{.Server.Os}}' 2>$null) -ne 'linux') {
    if ((Get-Date) -gt $limit) { throw 'Docker cannot run Linux containers' }
    Start-Sleep -Seconds 5
}
Write-Host 'Docker is ready to run Linux containers'

$composeFiles = '-f', 'docker-compose.yml', '-f', 'dev/ci/appveyor-compose.yml'
appveyor-retry docker-compose $composeFiles pull --quiet
docker-compose $composeFiles up -d
if ($LASTEXITCODE -ne 0) { throw 'Could not start the cozy-stack container' }

# Not `bash`, which can be the one of WSL. Without MSYS_NO_PATHCONV, the paths
# in the container would be converted to Windows paths.
$env:MSYS_NO_PATHCONV = '1'
& "$env:ProgramFiles\Git\bin\bash.exe" ./test/wait-for-stack.sh
$ready = $LASTEXITCODE -eq 0
Remove-Item Env:MSYS_NO_PATHCONV
if (-not $ready) { throw 'cozy-stack is not ready' }

if (-not (Test-Path .env.test)) {
    throw '.env.test is missing: the repository is not mounted in the container'
}
