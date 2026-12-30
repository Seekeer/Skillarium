; What the installer of Tauri does not know about this app.

; By default the app would go into %LOCALAPPDATA%\Skillarium, the folder of the engine.
!macro PlaceApp
  ${If} $INSTDIR == "$LOCALAPPDATA\Skillarium"
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Skillarium"
  ${EndIf}
!macroend

; Before the pages are shown; a silent installation has none.
!define MUI_CUSTOMFUNCTION_GUIINIT PreparePages
Function PreparePages
  !insertmacro PlaceApp
  ; "Restart and update" of the app before 0.9.1 means no questions, only the progress: /P.
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "--updated" $1
  ${IfNot} ${Errors}
    ${GetOptions} $0 "/P" $1
    ${If} ${Errors}
      Exec '"$EXEPATH" /P $0'
      Quit
    ${EndIf}
  ${EndIf}
FunctionEnd

; The app before 0.9.1 was built by electron-builder, which knows it under this name.
!define OLD_APP "Software\75c46918-6f2a-57ad-bfb0-fba28b17f238"
Var OldAppFolder
Var HadDesktopShortcut

; Windows shows the icon of the old version until it is told about the new one. Its search does not
; listen: it has pictures of its own, in a folder for every scale of the screen, and draws the
; missing ones again. They are named after the identifier of the app, with _ for every dot.
!macro RefreshIcon
  StrCpy $0 "$LOCALAPPDATA\Packages\Microsoft.Windows.Search_cw5n1h2txyewy\LocalState\AppIconCache"
  FindFirst $1 $2 "$0\*"
  ${DoWhile} $2 != ""
    Delete "$0\$2\io_github_seekeer_skillarium"
    FindNext $1 $2
  ${Loop}
  FindClose $1
  ${RefreshShellIcons}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro PlaceApp
  ReadRegStr $OldAppFolder HKCU "${OLD_APP}" "InstallLocation"
  ; The folder of the old app is removed with everything in it: the new one cannot be there.
  ${If} $OldAppFolder != ""
    StrLen $0 "$OldAppFolder\"
    StrCpy $1 "$INSTDIR\" $0
    ${If} $1 == "$OldAppFolder\"
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Skillarium"
    ${EndIf}
  ${EndIf}
  SetOutPath $INSTDIR
  StrCpy $HadDesktopShortcut 1
  ${IfNot} ${FileExists} "$DESKTOP\Skillarium.lnk"
    StrCpy $HadDesktopShortcut 0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; The old app goes only now that the new one is complete. Its uninstaller closes it and keeps
  ; the settings, and the shortcuts: they lead to the new app already.
  ${If} $OldAppFolder != ""
  ${AndIf} ${FileExists} "$OldAppFolder\Uninstall Skillarium.exe"
    InitPluginsDir
    CopyFiles /SILENT "$OldAppFolder\Uninstall Skillarium.exe" "$PLUGINSDIR\old-uninstaller.exe"
    ExecWait '"$PLUGINSDIR\old-uninstaller.exe" /S /KEEP_APP_DATA /currentuser --keep-shortcuts --updated _?=$OldAppFolder'
    ; On the desktop only where it was; the last page of the installer offers it as well.
    ${If} $HadDesktopShortcut = 1
      Call CreateOrUpdateDesktopShortcut
    ${Else}
      Delete "$DESKTOP\Skillarium.lnk"
    ${EndIf}
  ${EndIf}
  !insertmacro RefreshIcon
  ; The old app updates itself with this installer and asks to be started again.
  ClearErrors
  ${GetOptions} $CMDLINE "--force-run" $0
  ${IfNot} ${Errors}
    nsis_tauri_utils::RunAsUser "$INSTDIR\Skillarium.exe" ""
  ${EndIf}
!macroend
