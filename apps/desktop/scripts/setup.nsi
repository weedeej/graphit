Unicode true
RequestExecutionLevel user
ManifestDPIAware true
CRCCheck force
Name "Graphit"
OutFile "Graphit-Setup-${VERSION}.exe"
!define HOME "$LOCALAPPDATA\Programs\Graphit"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Graphit"
!define UNINSTALLER "Uninstall Graphit.exe"
!define OWNER ".graphit-install.ini"
!define LEGACY_WORKER "resources\app\dist\node-runtime.cjs"
InstallDir "${HOME}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "Graphit"
VIAddVersionKey /LANG=1033 "CompanyName" "ADJJ"
VIAddVersionKey /LANG=1033 "FileDescription" "Graphit Setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "ADJJ"

!include "MUI2.nsh"
!include "x64.nsh"
!include "payload.nsh"

!define MUI_ICON "graphit.ico"
!define MUI_UNICON "graphit.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\Graphit.exe"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var Stage
Var Upgrade
Var Lock

!macro Initialize
  SetShellVarContext current
  SetRegView 64
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\Graphit.Setup") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    MessageBox MB_OK|MB_ICONEXCLAMATION "Another Graphit setup is running." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "Graphit requires 64-bit Windows." /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  !insertmacro Initialize
FunctionEnd

Function un.onInit
  !insertmacro Initialize
FunctionEnd

; Windows can rename a running executable. Keep a write handle until after
; the move, allowing deletion/rename but preventing launches in the meantime.
!macro LockApp phase cancel
  retry_${phase}:
    StrCpy $Lock -1
    ${If} ${FileExists} "$INSTDIR\Graphit.exe"
      System::Call 'kernel32::CreateFileW(w "$INSTDIR\Graphit.exe", i 0x40000000, i 4, p 0, i 3, i 0, p 0) p.r0'
      ${If} $0 == -1
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Close Graphit and wait for its workers to finish, then retry." /SD IDCANCEL IDRETRY retry_${phase}
        Goto ${cancel}
      ${EndIf}
      StrCpy $Lock $0
    ${EndIf}
!macroend

!macro ReleaseLock
  ${If} $Lock != -1
    StrCpy $0 $Lock
    System::Call 'kernel32::CloseHandle(p r0)'
    StrCpy $Lock -1
  ${EndIf}
!macroend

!macro ManagedFiles action
  !insertmacro Payload ${action}
  !insertmacro ${action} "${OWNER}"
  !insertmacro ${action} "${UNINSTALLER}"
!macroend

!macro Backup file
  ${If} ${FileExists} "$INSTDIR\${file}"
    ${If} $Upgrade == 0
      Goto restore
    ${EndIf}
    ClearErrors
    Rename "$INSTDIR\${file}" "$Stage\old\${file}"
    IfErrors restore
  ${EndIf}
!macroend

!macro Replace file
  ClearErrors
  Rename "$Stage\new\${file}" "$INSTDIR\${file}"
  IfErrors undo
!macroend

!macro Undo file
  ${Unless} ${FileExists} "$Stage\new\${file}"
    Delete "$INSTDIR\${file}"
  ${EndUnless}
!macroend

!macro Restore file
  ${If} ${FileExists} "$Stage\old\${file}"
    ClearErrors
    Rename "$Stage\old\${file}" "$INSTDIR\${file}"
    IfErrors failed
  ${EndIf}
!macroend

!macro Remove file
  Delete "$INSTDIR\${file}"
!macroend

Section "Graphit"
  !insertmacro LockApp before cancel
  !insertmacro ReleaseLock
  StrCpy $Upgrade 0
  ReadINIStr $0 "$INSTDIR\${OWNER}" "Graphit" "Package"
  ${If} $0 == "@graphit/desktop"
    StrCpy $Upgrade 1
  ${EndIf}
  ClearErrors

  ; Stage on the destination volume. Move the old executable first and the new
  ; executable last so a shortcut cannot start a partially updated app.
  SetOutPath "$INSTDIR"
  GetTempFileName $Stage "$INSTDIR"
  IfErrors failed
  Delete "$Stage"
  CreateDirectory "$Stage"
  IfErrors failed
  !insertmacro Extract
  SetOutPath "$INSTDIR"
  WriteINIStr "$Stage\new\${OWNER}" "Graphit" "Package" "@graphit/desktop"
  WriteUninstaller "$Stage\new\${UNINSTALLER}"
  IfErrors discard
  !insertmacro LockApp commit discard
  !insertmacro Backup "Graphit.exe"
  !insertmacro ReleaseLock
  ; Retire the old bundled worker only on a managed upgrade. A failed
  ; replacement restores it alongside the rest of the previous version.
  ${If} $Upgrade == 1
    !insertmacro Backup "${LEGACY_WORKER}"
  ${EndIf}
  !insertmacro ManagedFiles Backup
  !insertmacro CreateDirectories
  !insertmacro ManagedFiles Replace
  !insertmacro Replace "Graphit.exe"
  RMDir /r "$Stage"

  ; Explicit /D= targets are self-contained. They must never take over the
  ; user's installed app, Start menu shortcut or uninstall registration.
  ${If} $INSTDIR == "${HOME}"
    ${Unless} ${FileExists} "$SMPROGRAMS\Graphit.lnk"
      CreateShortcut "$SMPROGRAMS\Graphit.lnk" "$INSTDIR\Graphit.exe"
      GetFileTime "$SMPROGRAMS\Graphit.lnk" $0 $1
      WriteRegStr HKCU "${KEY}" "StartMenuShortcut" "$0:$1"
    ${EndUnless}
    WriteRegStr HKCU "${KEY}" "DisplayName" "Graphit"
    WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${KEY}" "Publisher" "ADJJ"
    WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\Graphit.exe"
    WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\${UNINSTALLER}"'
    WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\${UNINSTALLER}" /S'
    WriteRegDWORD HKCU "${KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${KEY}" "NoRepair" 1
  ${EndIf}
  Goto done

  undo:
    !insertmacro ManagedFiles Undo
  restore:
    !insertmacro ReleaseLock
    !insertmacro ManagedFiles Restore
    !insertmacro Restore "${LEGACY_WORKER}"
    !insertmacro Restore "Graphit.exe"
  discard:
    RMDir /r "$Stage"
  failed:
    MessageBox MB_OK|MB_ICONSTOP "Could not install Graphit. Close the app and check that its install folder is writable and contains no conflicting files." /SD IDOK
  cancel:
    SetErrorLevel 1
    Abort
  done:
SectionEnd

Section "Uninstall"
  ReadINIStr $0 "$INSTDIR\${OWNER}" "Graphit" "Package"
  ${If} $0 != "@graphit/desktop"
    Goto failed
  ${EndIf}
  !insertmacro LockApp uninstall cancel
  ClearErrors
  Delete "$INSTDIR\Graphit.exe"
  IfErrors failed
  !insertmacro ReleaseLock
  !insertmacro Payload Remove
  IfErrors failed
  !insertmacro RemoveDirectories
  ${If} $INSTDIR == "${HOME}"
    ; Keep a user's replacement shortcut even when they gave it the same name.
    ReadRegStr $2 HKCU "${KEY}" "StartMenuShortcut"
    GetFileTime "$SMPROGRAMS\Graphit.lnk" $0 $1
    ${If} $2 == "$0:$1"
      Delete "$SMPROGRAMS\Graphit.lnk"
    ${EndIf}
    DeleteRegKey HKCU "${KEY}"
  ${EndIf}
  Delete "$INSTDIR\${OWNER}"
  Delete "$INSTDIR\${UNINSTALLER}"
  RMDir "$INSTDIR"
  Goto done
  failed:
    MessageBox MB_OK|MB_ICONSTOP "Could not remove Graphit. Close the app and run the uninstaller again." /SD IDOK
  cancel:
    SetErrorLevel 1
    Abort
  done:
SectionEnd
