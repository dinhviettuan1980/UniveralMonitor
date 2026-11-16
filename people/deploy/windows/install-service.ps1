# Register supervisor.py as the Windows service "PeopleMonitor" (NSSM), running as the
# current user so it can use that user's SSH key (~\.ssh\id_ed25519) for the VPS tunnel.
# Run in an elevated PowerShell:  powershell -ExecutionPolicy Bypass -File deploy\windows\install-service.ps1
# Asks once for the account's Windows password (needed to run a service as that user).
param(
    [string]$Account = "$env:USERDOMAIN\$env:USERNAME",
    [string]$Name = "PeopleMonitor"
)
$ErrorActionPreference = "Stop"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run this script in an elevated (Administrator) PowerShell."
}
$Root = (Resolve-Path "$PSScriptRoot\..\..").Path
$Py = Join-Path $Root "venv\Scripts\python.exe"
if (-not (Test-Path $Py)) { throw "venv not found: $Py" }

# A stable copy of nssm.exe next to the repo (the winget path changes with versions).
$Nssm = Join-Path (Split-Path $Root) "tools\nssm.exe"
if (-not (Test-Path $Nssm)) {
    $src = Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\NSSM.NSSM*\*\win64\nssm.exe" -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $src) { $src = Get-Command nssm -ErrorAction SilentlyContinue | ForEach-Object { Get-Item $_.Source } }
    if (-not $src) { throw "nssm not found: winget install NSSM.NSSM" }
    New-Item -ItemType Directory -Force (Split-Path $Nssm) | Out-Null
    Copy-Item $src.FullName $Nssm
}

$cred = Get-Credential -UserName $Account -Message "Windows password of $Account (the service runs as this user)"
$pass = $cred.GetNetworkCredential().Password
# Check the password now: a wrong one only shows up later as service error 1069 (logon failure).
# LogonUser with LOGON32_LOGON_SERVICE is exactly what the service will do (PrincipalContext.ValidateCredentials
# gives false negatives for local accounts on domain-joined machines).
Add-Type -Namespace PM -Name Logon -MemberDefinition @'
[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern bool LogonUser(string user, string domain, string pass, int type, int provider, out IntPtr token);
'@
$dom, $usr = $Account.Split("\")
if ($dom -ieq $env:COMPUTERNAME) { $dom = "." }
$tok = [IntPtr]::Zero
if (-not [PM.Logon]::LogonUser($usr, $dom, $pass, 5, 0, [ref]$tok)) {
    throw "Wrong Windows password for $Account (the PIN is not the password). Nothing was changed."
}
# nssm writes progress to stderr; in Windows PowerShell 5.1 that must not count as a terminating error.
$ErrorActionPreference = "Continue"

if (Get-Service $Name -ErrorAction SilentlyContinue) {
    & $Nssm stop $Name | Out-Null
    & $Nssm remove $Name confirm | Out-Null
}
& $Nssm install $Name $Py "-u supervisor.py"
& $Nssm set $Name AppDirectory $Root
& $Nssm set $Name DisplayName "PeopleMonitor"
& $Nssm set $Name Description "PeopleMonitor: P2P camera tunnel, capture, web, Telegram, reverse SSH tunnel (supervisor.py)"
& $Nssm set $Name Start SERVICE_AUTO_START
& $Nssm set $Name ObjectName $Account $pass      # also grants "Log on as a service"
# Stop: Ctrl+C first (supervisor stops its children cleanly), then harder methods.
& $Nssm set $Name AppStopMethodConsole 30000
& $Nssm set $Name AppStopMethodWindow 5000
& $Nssm set $Name AppStopMethodThreads 5000
& $Nssm set $Name AppKillProcessTree 1
# Restart supervisor.py whenever it exits.
& $Nssm set $Name AppExit Default Restart
& $Nssm set $Name AppRestartDelay 10000
& $Nssm set $Name AppThrottle 30000
# No AppStdout/AppStderr: with NSSM's output redirection the service hangs in STOP_PENDING after
# the app has exited. supervisor.py writes run.log (and its own crashes) itself.
& $Nssm reset $Name AppStdout
& $Nssm reset $Name AppStderr
& $Nssm reset $Name AppRotateFiles
# If nssm itself crashes, the Service Control Manager restarts it.
sc.exe failure $Name reset= 86400 actions= restart/60000/restart/60000/restart/60000 | Out-Null

# A supervisor started by hand would block the service one (single instance).
& $Py (Join-Path $Root "supervisor.py") stop
& $Nssm start $Name
Start-Sleep 5
& $Nssm status $Name
