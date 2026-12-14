; Folio Reader — Windows installer (NSIS). Builds on Windows or Linux with makensis.
;   makensis -DSRC=<path to win-unpacked> -DOUTFILE=<setup.exe> installer/folio-reader.nsi
Unicode true
ManifestDPIAware true
SetCompressor /SOLID lzma

!define APPNAME   "Folio Reader"
!define APPEXE    "Folio Reader.exe"
!define VERSION   "1.0.10"
!define PUBLISHER "Folio"
!define PROGID    "FolioReader.PDF"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FolioReader"
!define THUMB_CLSID "{36DC0A6E-5BE7-4FCA-9630-99EF00B36684}"
!define THUMB_SHELLEX "{E357FCCD-A995-4576-B01F-234630154E96}" ; IThumbnailProvider
!define THUMB_DIR "resources\thumbnails"
!ifndef SRC
  !define SRC "..\release\win-unpacked"
!endif
!ifndef OUTFILE
  !define OUTFILE "..\release\Folio Reader Setup ${VERSION}.exe"
!endif

Name "${APPNAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\${APPNAME}"
InstallDirRegKey HKCU "Software\FolioReader" "InstallDir"
RequestExecutionLevel user
BrandingText "${APPNAME} ${VERSION}"
VIProductVersion "1.0.10.0"
VIAddVersionKey "ProductName" "${APPNAME}"
VIAddVersionKey "FileDescription" "${APPNAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "${PUBLISHER}"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026"

!include "MUI2.nsh"
!include "FileFunc.nsh"
!define MUI_ICON   "..\assets\icon.ico"
!define MUI_UNICON "..\assets\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APPEXE}"
!define MUI_FINISHPAGE_RUN_TEXT "Launch ${APPNAME}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

!macro MoveAsideLoadedDll FILE
  IfFileExists "${FILE}" 0 +4
    Delete "${FILE}.old"
    Rename "${FILE}" "${FILE}.old"
    Delete /REBOOTOK "${FILE}.old"
!macroend

Function .onInit
  ; Ask a running copy to close before files are replaced.
  nsExec::Exec 'cmd /c tasklist /FI "IMAGENAME eq ${APPEXE}" | find /I "${APPEXE}"'
  Pop $1
  StrCmp $1 "0" 0 +3
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "${APPNAME} is running. Please close it, then click OK." IDOK +2
    Abort
FunctionEnd

Section "!${APPNAME}" SecApp
  SectionIn RO
  SetOutPath "$INSTDIR"
  ; Explorer's thumbnail helper may have the old thumbnail DLLs loaded. Windows allows
  ; renaming a loaded DLL, so move them aside and delete them now or after a restart.
  !insertmacro MoveAsideLoadedDll "$INSTDIR\${THUMB_DIR}\folio-thumbnails.dll"
  !insertmacro MoveAsideLoadedDll "$INSTDIR\${THUMB_DIR}\pdfium.dll"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  File /r "${SRC}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall ${APPNAME}.exe"

  CreateShortcut "$SMPROGRAMS\${APPNAME}.lnk" "$INSTDIR\${APPEXE}" "" "$INSTDIR\${APPEXE}" 0

  ; "Open with" registration for .pdf (does not take over the user's default PDF app).
  WriteRegStr HKCU "Software\Classes\${PROGID}" "" "PDF Document"
  WriteRegStr HKCU "Software\Classes\${PROGID}\DefaultIcon" "" '"$INSTDIR\${APPEXE}",0'
  WriteRegStr HKCU "Software\Classes\${PROGID}\shell\open\command" "" '"$INSTDIR\${APPEXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\.pdf\OpenWithProgids" "${PROGID}" ""
  WriteRegStr HKCU "Software\Classes\Applications\${APPEXE}\shell\open\command" "" '"$INSTDIR\${APPEXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\Applications\${APPEXE}\SupportedTypes" ".pdf" ""
  WriteRegStr HKCU "Software\Classes\Applications\${APPEXE}" "FriendlyAppName" "${APPNAME}"
  ; Lets Windows list Folio Reader under Settings > Default apps.
  WriteRegStr HKCU "Software\FolioReader\Capabilities" "ApplicationName" "${APPNAME}"
  WriteRegStr HKCU "Software\FolioReader\Capabilities" "ApplicationDescription" "View, search, print and annotate PDF documents"
  WriteRegStr HKCU "Software\FolioReader\Capabilities\FileAssociations" ".pdf" "${PROGID}"
  WriteRegStr HKCU "Software\RegisteredApplications" "${APPNAME}" "Software\FolioReader\Capabilities"
  WriteRegStr HKCU "Software\FolioReader" "InstallDir" "$INSTDIR"

  ; Apps & features entry.
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName" "${APPNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher" "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon" '"$INSTDIR\${APPEXE}",0'
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" '"$INSTDIR\Uninstall ${APPNAME}.exe"'
  WriteRegStr HKCU "${UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\Uninstall ${APPNAME}.exe" /S'
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINSTKEY}" "EstimatedSize" "$0"

  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
SectionEnd

Section "PDF thumbnails in File Explorer" SecThumbs
  ; Explorer asks this handler to draw a preview of page 1 for .pdf files.
  ; This installer is a 32-bit program: without SetRegView 64, Windows silently redirects
  ; HKCU\Software\Classes\CLSID to Wow6432Node, where 64-bit Explorer never looks.
  SetRegView 64
  WriteRegStr HKCU "Software\Classes\CLSID\${THUMB_CLSID}" "" "Folio Reader PDF Thumbnail Handler"
  WriteRegStr HKCU "Software\Classes\CLSID\${THUMB_CLSID}\InprocServer32" "" "$INSTDIR\${THUMB_DIR}\folio-thumbnails.dll"
  WriteRegStr HKCU "Software\Classes\CLSID\${THUMB_CLSID}\InprocServer32" "ThreadingModel" "Apartment"
  WriteRegStr HKCU "Software\Classes\.pdf\ShellEx\${THUMB_SHELLEX}" "" "${THUMB_CLSID}"
  WriteRegStr HKCU "Software\Classes\${PROGID}\ShellEx\${THUMB_SHELLEX}" "" "${THUMB_CLSID}"
  ; Clean up the misplaced 32-bit copy written by version 1.0.8.
  SetRegView 32
  DeleteRegKey HKCU "Software\Classes\CLSID\${THUMB_CLSID}"
  SetRegView 64
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
SectionEnd

Section "Desktop shortcut" SecDesktop
  CreateShortcut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\${APPEXE}" "" "$INSTDIR\${APPEXE}" 0
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecApp} "The ${APPNAME} application, Start menu shortcut and $\"Open with$\" entry for PDF files."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecThumbs} "Show a preview of the first page as the icon of PDF files in File Explorer."
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "Add a ${APPNAME} shortcut to the desktop."
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  ; Thumbnail handler: remove our registration (only if it is still ours), then the DLLs.
  SetRegView 32
  DeleteRegKey HKCU "Software\Classes\CLSID\${THUMB_CLSID}"
  SetRegView 64
  ReadRegStr $0 HKCU "Software\Classes\.pdf\ShellEx\${THUMB_SHELLEX}" ""
  StrCmp $0 "${THUMB_CLSID}" 0 +2
    DeleteRegKey HKCU "Software\Classes\.pdf\ShellEx\${THUMB_SHELLEX}"
  DeleteRegKey HKCU "Software\Classes\CLSID\${THUMB_CLSID}"
  !insertmacro MoveAsideLoadedDll "$INSTDIR\${THUMB_DIR}\folio-thumbnails.dll"
  !insertmacro MoveAsideLoadedDll "$INSTDIR\${THUMB_DIR}\pdfium.dll"
  Delete "$SMPROGRAMS\${APPNAME}.lnk"
  Delete "$DESKTOP\${APPNAME}.lnk"
  RMDir /r "$INSTDIR"
  RMDir /r /REBOOTOK "$INSTDIR"
  DeleteRegKey HKCU "Software\Classes\${PROGID}"
  DeleteRegValue HKCU "Software\Classes\.pdf\OpenWithProgids" "${PROGID}"
  DeleteRegKey HKCU "Software\Classes\Applications\${APPEXE}"
  DeleteRegValue HKCU "Software\RegisteredApplications" "${APPNAME}"
  DeleteRegKey HKCU "Software\FolioReader"
  DeleteRegKey HKCU "${UNINSTKEY}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
SectionEnd
