; AZZARO one-click installer: installs for this Windows user only (no admin), adds Desktop and Start shortcuts,
; and opens AZZARO when it's done. AZZARO's own updater runs this same installer silently for updates.
; Your settings live in %APPDATA%\AZZARO and are never touched by installing, updating or uninstalling.
Unicode true
!include "FileFunc.nsh"
!define APPNAME "AZZARO"
!ifndef VERSION
  !define VERSION "4.1.0"
!endif
!define UNINST "Software\Microsoft\Windows\CurrentVersion\Uninstall\AZZARO"
Name "${APPNAME}"
Caption "Installing AZZARO"
OutFile "..\dist\AZZARO-Setup.exe"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\AZZARO"
SetCompressor /SOLID lzma
Icon "..\build\icon.ico"
UninstallIcon "..\build\icon.ico"
AutoCloseWindow true
ShowInstDetails nevershow
ShowUninstDetails nevershow
BrandingText "AZZARO ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "AZZARO"
VIAddVersionKey "FileDescription" "AZZARO installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "torz"
VIAddVersionKey "LegalCopyright" "Personal app"
Page instfiles
UninstPage instfiles

Function closeApp
  nsExec::Exec 'taskkill /IM AZZARO.exe /T /F'
  Pop $0
  Sleep 700
FunctionEnd

Section "AZZARO"
  Call closeApp
  SetOutPath "$INSTDIR"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  File /r "..\dist\win-unpacked\*.*"
  WriteUninstaller "$INSTDIR\Uninstall AZZARO.exe"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--updated" $R1
  IfErrors 0 skipShortcuts
    CreateShortcut "$DESKTOP\AZZARO.lnk" "$INSTDIR\AZZARO.exe"
    CreateShortcut "$SMPROGRAMS\AZZARO.lnk" "$INSTDIR\AZZARO.exe"
  skipShortcuts:
  WriteRegStr HKCU "${UNINST}" "DisplayName" "AZZARO"
  WriteRegStr HKCU "${UNINST}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST}" "Publisher" "torz"
  WriteRegStr HKCU "${UNINST}" "DisplayIcon" "$INSTDIR\AZZARO.exe"
  WriteRegStr HKCU "${UNINST}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST}" "UninstallString" '"$INSTDIR\Uninstall AZZARO.exe"'
  WriteRegStr HKCU "${UNINST}" "QuietUninstallString" '"$INSTDIR\Uninstall AZZARO.exe" /S'
  WriteRegDWORD HKCU "${UNINST}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST}" "NoRepair" 1
SectionEnd

Function .onInstSuccess
  IfSilent 0 run
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "--force-run" $R1
    IfErrors done
  run:
    Exec '"$INSTDIR\AZZARO.exe"'
  done:
FunctionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /IM AZZARO.exe /T /F'
  Pop $0
  Sleep 700
  Delete "$DESKTOP\AZZARO.lnk"
  Delete "$SMPROGRAMS\AZZARO.lnk"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINST}"
SectionEnd
