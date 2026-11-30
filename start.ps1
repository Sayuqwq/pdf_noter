param([switch]$PrintLaunchArguments)
$ErrorActionPreference = 'Stop'
$taskRoot = $PSScriptRoot
if (-not $PrintLaunchArguments -and (Test-Path -LiteralPath (Join-Path $taskRoot 'PDFNoter.exe'))) {
    Start-Process -FilePath (Join-Path $taskRoot 'PDFNoter.exe') -WindowStyle Hidden
    return
}
$taskUrl = 'http://127.0.0.1:8765'
$taskProfile = Join-Path $taskRoot 'data\edge-profile'
function Get-EdgeArguments([string]$address) {
    return @(
        ('--app=' + $address),
        '--window-size=1440,1000',
        ('--user-data-dir=' + $taskProfile),
        '--disable-features=msEdgeMouseGestureSupported,msEdgeMouseGestureDefaultEnabled',
        '--enable-features=kEdgeMouseGestureDisabledInCN'
    )
}
if ($PrintLaunchArguments) {
    Get-EdgeArguments $taskUrl | ConvertTo-Json
    return
}
$taskPython = Join-Path $taskRoot '.venv\Scripts\python.exe'
if (-not (Test-Path -LiteralPath $taskPython)) {
    $taskPython = (Get-Command python -ErrorAction Stop).Source
}
$taskArguments = @('-X', 'utf8', ('"' + (Join-Path $taskRoot 'launcher.py') + '"'))
if (-not (Test-Path -LiteralPath (Join-Path $taskRoot 'browser\chrome.exe'))) {
    $taskEdge = Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'
    if (-not (Test-Path -LiteralPath $taskEdge)) { throw 'A Chromium browser is required.' }
    $taskArguments += @('--browser', ('"' + $taskEdge + '"'))
}
Start-Process -FilePath $taskPython -ArgumentList $taskArguments -WorkingDirectory $taskRoot -WindowStyle Hidden
