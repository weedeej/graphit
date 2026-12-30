param(
    [Parameter(Mandatory)] [string] $Installer,
    [Parameter(Mandatory)] [string] $Package
)

$ErrorActionPreference = 'Stop'
$installerPath = (Get-Item -LiteralPath $Installer).FullName
$packagePath = (Get-Item -LiteralPath $Package).FullName
$manifest = Get-Content -LiteralPath (Join-Path $packagePath 'resources\app\package.json') -Raw | ConvertFrom-Json
$info = (Get-Item -LiteralPath $installerPath).VersionInfo
if ($info.ProductName -ne 'Graphit' -or $info.CompanyName -ne 'ADJJ' -or
    $info.FileVersion -ne $manifest.version -or $info.ProductVersion -ne $manifest.version) {
    throw 'Installer metadata does not match the Graphit package.'
}

$temporary = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$name = 'Graphit setup ' + [char]0x6E2C + [char]0x8A66 + ' ' + [Guid]::NewGuid().ToString()
$target = Join-Path $temporary $name
$executable = Join-Path $target 'Graphit.exe'
$uninstaller = Join-Path $target 'Uninstall Graphit.exe'
$sample = Join-Path $target 'resources\app\dist\main.cjs'
$legacyWorker = Join-Path $target 'resources\app\dist\node-runtime.cjs'
$unrelated = Join-Path $target 'resources\app\dist\keep.txt'

function Invoke-GraphitSetup {
    param([switch] $ExpectFailure)
    # NSIS requires /D= to be last and unquoted, including for paths with spaces.
    $process = Start-Process -FilePath $installerPath -ArgumentList "/S /D=$target" -WindowStyle Hidden -PassThru -Wait
    if (($process.ExitCode -ne 0) -ne $ExpectFailure.IsPresent) {
        throw "Unexpected setup exit code $($process.ExitCode)."
    }
}

function Assert-GraphitPayload {
    foreach ($file in Get-ChildItem -LiteralPath $packagePath -Recurse -File) {
        $relative = $file.FullName.Substring($packagePath.Length + 1)
        $installed = Join-Path $target $relative
        if ((Get-FileHash -LiteralPath $installed).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
            throw "Installed file differs from package at $relative."
        }
    }
}

New-Item -Path $target -ItemType Directory | Out-Null
try {
    Invoke-GraphitSetup
    Assert-GraphitPayload
    if (Test-Path -LiteralPath $legacyWorker) { throw 'Setup shipped the retired worker.' }
    Set-Content -LiteralPath $legacyWorker -Value 'old worker'
    Set-Content -LiteralPath $unrelated -Value 'keep'
    Set-Content -LiteralPath $sample -Value 'old'
    $lock = [IO.File]::Open($executable, 'Open', 'Read', 'Read')
    try {
        Invoke-GraphitSetup -ExpectFailure
        if ((Get-Content -LiteralPath $sample) -ne 'old') { throw 'Setup touched a busy app.' }
        if ((Get-Content -LiteralPath $legacyWorker) -ne 'old worker') { throw 'Setup touched a busy worker.' }
    } finally {
        $lock.Dispose()
    }

    Invoke-GraphitSetup
    Assert-GraphitPayload
    if (Test-Path -LiteralPath $legacyWorker) { throw 'Upgrade left the retired worker in place.' }
    $process = Start-Process -FilePath $uninstaller -ArgumentList '/S' -WindowStyle Hidden -PassThru -Wait
    $leftovers = @(Get-ChildItem -LiteralPath $target -Recurse -Force -File)
    if ($process.ExitCode -ne 0 -or $leftovers.Count -ne 1 -or
        $leftovers[0].FullName -ne $unrelated -or (Get-Content -LiteralPath $unrelated) -ne 'keep') {
        throw 'Uninstall must remove the app and preserve unrelated files.'
    }
    Write-Output "Graphit $($manifest.version) passed install, busy app, reinstall and uninstall checks."
} finally {
    $resolved = (Resolve-Path -LiteralPath $target).Path
    if ($resolved -eq [IO.Path]::Combine($temporary, $name)) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
