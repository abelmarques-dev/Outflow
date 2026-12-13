# Adds or removes the Windows task that starts the app without its window at boot, before anyone signs in (for the phone; see
# lib/autostart.mjs). Run elevated by the app itself (Settings > Phone access asks Windows first).
# The task runs as the user without storing their password ("S4U"): it can use their files and the internet, which is all the app needs.
# What happened goes to -Log (the app shows it when something fails: this window is hidden).
param(
  [Parameter(Mandatory)] [ValidateSet('install', 'remove')] [string] $Action,
  [Parameter(Mandatory)] [string] $TaskName,
  [Parameter(Mandatory)] [string] $Launcher,
  [string] $User = "$env:USERDOMAIN\$env:USERNAME",
  [string] $Log = "$env:TEMP\subscriptions-autostart.log"
)
$ErrorActionPreference = 'Stop'
function Say($text) { "$(Get-Date -Format s) $text" | Out-File -Append -Encoding utf8 $Log }

try {
  Say "$Action '$TaskName' for $User (running as $env:USERDOMAIN\$env:USERNAME)"
  if ($Action -eq 'remove') {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }
    Say 'removed'
    exit 0
  }

  # Not $action: PowerShell names ignore case, so it would be the -Action parameter (and fail its install/remove check).
  $taskAction = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"`"$Launcher`"`""
  $taskTrigger = New-ScheduledTaskTrigger -AtStartup
  $taskPrincipal = New-ScheduledTaskPrincipal -UserId $User -LogonType S4U -RunLevel Limited
  # No time limit, also on battery; if it stops with an error, Windows tries again a few times.
  $taskSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $TaskName -Action $taskAction -Trigger $taskTrigger -Principal $taskPrincipal -Settings $taskSettings `
    -Description 'Outflow without its window, started at boot: phone access before sign-in (Settings > Phone access in the app). Reminders wait for the app.' -Force | Out-Null
  Say 'installed'
  exit 0
} catch {
  Say "FAILED: $($_.Exception.Message)"
  exit 1
}
