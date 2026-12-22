; SparkleX NSIS Lifecycle Hooks
; Only stops SparkleX's own process / optional service on uninstall or upgrade.
; Never touches unrelated mihomo.exe instances or user proxy settings.

!macro NSIS_HOOK_PREINSTALL
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM SparkleX.exe'
  Sleep 800
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM SparkleX.exe /F /T'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop SparkleXService'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM SparkleX.exe'
  Sleep 800
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM SparkleX.exe /F /T'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop SparkleXService'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" delete SparkleXService'
!macroend
