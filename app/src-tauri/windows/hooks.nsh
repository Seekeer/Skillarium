; What the installer of Tauri does not know about this app.

; By default the app would go into %LOCALAPPDATA%\Skillarium, the folder of the engine.
!macro PlaceApp
  ${If} $INSTDIR == "$LOCALAPPDATA\Skillarium"
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Skillarium"
  ${EndIf}
!macroend

; Before the pages are shown; a silent installation has none.
!define MUI_CUSTOMFUNCTION_GUIINIT PlaceAppOnPages
Function PlaceAppOnPages
  !insertmacro PlaceApp
FunctionEnd

; The app before 1.0 was built by electron-builder, which knows it under this name.
!define OLD_APP "Software\75c46918-6f2a-57ad-bfb0-fba28b17f238"
Var OldAppFolder
Var HadDesktopShortcut

!macro NSIS_HOOK_PREINSTALL
  !insertmacro PlaceApp
  SetOutPath $INSTDIR
  ; Files that a new engine does not have any more must not stay in it.
  RMDir /r "$INSTDIR\engine"
  ReadRegStr $OldAppFolder HKCU "${OLD_APP}" "InstallLocation"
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
    ${If} $HadDesktopShortcut = 0
    ${AndIf} ${Silent}
      Delete "$DESKTOP\Skillarium.lnk"
    ${EndIf}
  ${EndIf}
  ; The old app updates itself with this installer and asks to be started again.
  ClearErrors
  ${GetOptions} $CMDLINE "--force-run" $0
  ${IfNot} ${Errors}
    nsis_tauri_utils::RunAsUser "$INSTDIR\Skillarium.exe" ""
  ${EndIf}
!macroend
