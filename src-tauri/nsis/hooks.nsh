; Prismline NSIS Lifecycle Hooks
; Only stops Prismline's own process / optional service on uninstall or upgrade.
; Never touches unrelated mihomo.exe instances, legacy SparkleX, or user proxy settings.

!macro NSIS_HOOK_PREINSTALL
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM Prismline.exe'
  Sleep 800
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM Prismline.exe /F /T'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop PrismlineService'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM Prismline.exe'
  Sleep 800
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM Prismline.exe /F /T'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" stop PrismlineService'
  nsExec::ExecToLog '"$SYSDIR\sc.exe" delete PrismlineService'
!macroend
