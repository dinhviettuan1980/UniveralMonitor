# Keep the machine awake 24/7 on mains power, and keep Windows Update from rebooting it
# during the day. Battery settings are left as they are.
# Run in an elevated PowerShell:  powershell -ExecutionPolicy Bypass -File deploy\windows\power-24x7.ps1
$ErrorActionPreference = "Stop"
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "Run this script in an elevated (Administrator) PowerShell."
}

# --- Power (plugged in): never sleep / hibernate, closing the lid does nothing, screen off after 10 min.
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /change monitor-timeout-ac 10
powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0
powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP UNATTENDSLEEP 0   # "system unattended sleep timeout"
powercfg /setactive SCHEME_CURRENT

# --- Windows Update: widest active hours (18 h) and no automatic restart while someone is signed in.
$ux = "HKLM:\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings"
New-Item -Force $ux -ErrorAction SilentlyContinue | Out-Null
Set-ItemProperty $ux SmartActiveHoursState 0 -Type DWord      # do not let Windows move the hours
Set-ItemProperty $ux ActiveHoursStart 6 -Type DWord
Set-ItemProperty $ux ActiveHoursEnd 0 -Type DWord             # 06:00 -> 24:00 (restarts only 00:00-06:00)
$au = "HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU"
New-Item -Force $au -ErrorAction SilentlyContinue | Out-Null
Set-ItemProperty $au NoAutoRebootWithLoggedOnUsers 1 -Type DWord

"--- result (AC)"
foreach ($s in @("SUB_SLEEP STANDBYIDLE", "SUB_SLEEP HIBERNATEIDLE", "SUB_SLEEP UNATTENDSLEEP", "SUB_BUTTONS LIDACTION", "SUB_VIDEO VIDEOIDLE")) {
    $a = $s.Split(" ")   # /qh: also shows hidden settings (lid action, unattended sleep)
    $v = powercfg /qh SCHEME_CURRENT $a[0] $a[1] | Select-String "Current AC" | Select-Object -First 1
    "{0,-26} {1}" -f $a[1], ($v -replace ".*: ", "")
}
Get-ItemProperty $ux | Select-Object ActiveHoursStart, ActiveHoursEnd, SmartActiveHoursState | Format-List
