param(
    [int]$Port = 8080,
    [switch]$NoBrowser
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppFile = Join-Path $ScriptDir "app.py"
$Url = "http://127.0.0.1:$Port"

function Open-StudyBrowser {
    param([string]$TargetUrl)
    $BravePaths = @(
        "C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe",
        "C:\Program Files (x86)\BraveSoftware\Brave-Browser\Application\brave.exe",
        (Join-Path $env:LOCALAPPDATA "BraveSoftware\Brave-Browser\Application\brave.exe")
    )
    foreach ($Brave in $BravePaths) {
        if (Test-Path $Brave) {
            Start-Process -FilePath $Brave -ArgumentList $TargetUrl
            return
        }
    }
    Start-Process $TargetUrl
}

$PortOpen = $false
try {
    $Tcp = New-Object System.Net.Sockets.TcpClient
    $Async = $Tcp.BeginConnect("127.0.0.1", $Port, $null, $null)
    $Wait = $Async.AsyncWaitHandle.WaitOne(300, $false)
    if ($Wait -and $Tcp.Connected) {
        $PortOpen = $true
    }
    $Tcp.Close()
} catch {
    $PortOpen = $false
}

if ($PortOpen) {
    if (-not $NoBrowser) {
        Open-StudyBrowser -TargetUrl $Url
    }
    exit 0
}

$PythonCandidates = @(
    (Join-Path $ScriptDir ".venv\Scripts\pythonw.exe"),
    (Join-Path $ScriptDir ".venv\Scripts\python.exe"),
    (Join-Path $env:USERPROFILE "Gravity\.venv\Scripts\pythonw.exe"),
    (Join-Path $env:USERPROFILE "Gravity\.venv\Scripts\python.exe")
)

$PythonExe = $null
foreach ($Cand in $PythonCandidates) {
    if (Test-Path $Cand) {
        $PythonExe = $Cand
        break
    }
}

if (-not $PythonExe) {
    $AllPyw = Get-Command "pythonw" -All -ErrorAction SilentlyContinue
    foreach ($Cmd in $AllPyw) {
        if ($Cmd.Source -and ($Cmd.Source -notlike "*WindowsApps*")) {
            $PythonExe = $Cmd.Source
            break
        }
    }
}

if (-not $PythonExe) {
    $AllPy = Get-Command "python" -All -ErrorAction SilentlyContinue
    foreach ($Cmd in $AllPy) {
        if ($Cmd.Source -and ($Cmd.Source -notlike "*WindowsApps*")) {
            $PythonExe = $Cmd.Source
            break
        }
    }
}

if (-not $PythonExe) {
    Write-Error "Python 3 not found. Install Python 3 or activate your Gravity virtual environment."
    exit 1
}

Start-Process -FilePath $PythonExe -ArgumentList "`"$AppFile`" $Port" -WorkingDirectory $ScriptDir -WindowStyle Hidden
Start-Sleep -Milliseconds 850
if (-not $NoBrowser) {
    Open-StudyBrowser -TargetUrl $Url
}
