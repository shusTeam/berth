Unicode True

!ifndef ARG_VERSION
  !define ARG_VERSION "0.1.0-rc.1"
!endif
!ifndef ARG_WIN_VERSION
  !define ARG_WIN_VERSION "0.1.0.0"
!endif
!ifndef ARG_ARCH
  !define ARG_ARCH "amd64"
!endif
!ifndef ARG_ICON_PATH
  !define ARG_ICON_PATH "..\..\cmd\berth-gui\assets\appicon.ico"
!endif
!ifndef ARG_EXE_PATH
  !define ARG_EXE_PATH "..\..\bin\berth.exe"
!endif
!ifndef ARG_COM_PATH
  !define ARG_COM_PATH "..\..\bin\berth.com"
!endif
!ifndef ARG_OUT_FILE
  !define ARG_OUT_FILE "..\..\dist\Berth-${ARG_VERSION}-windows-${ARG_ARCH}-setup.exe"
!endif

!define PRODUCT_NAME "Berth"
!define PRODUCT_PUBLISHER "shusTeam"
!define PRODUCT_WEB_SITE "https://github.com/shusTeam/berth"
!define UNINST_REG_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Berth"
!define USER_ENV_REG_KEY "Environment"

Name "${PRODUCT_NAME} ${ARG_VERSION}"
OutFile "${ARG_OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\Berth"
InstallDirRegKey HKCU "${UNINST_REG_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUninstDetails show
ManifestDPIAware true

VIProductVersion "${ARG_WIN_VERSION}"
VIFileVersion "${ARG_WIN_VERSION}"
VIAddVersionKey "CompanyName" "${PRODUCT_PUBLISHER}"
VIAddVersionKey "FileDescription" "Berth Installer"
VIAddVersionKey "ProductVersion" "${ARG_VERSION}"
VIAddVersionKey "FileVersion" "${ARG_VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright (c) ${PRODUCT_PUBLISHER}"
VIAddVersionKey "ProductName" "${PRODUCT_NAME}"

!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"

!define MUI_ICON "${ARG_ICON_PATH}"
!define MUI_UNICON "${ARG_ICON_PATH}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\berth.exe"
!define MUI_FINISHPAGE_RUN_TEXT "$(LAUNCH_BERTH_TEXT)"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString ARCH_UNSUPPORTED ${LANG_ENGLISH} "This installer requires a 64-bit version of Windows."
LangString ARCH_UNSUPPORTED ${LANG_SIMPCHINESE} "此安装包需要 64 位 Windows 系统。"
LangString STOPPING_RUNNING ${LANG_ENGLISH} "Stopping running Berth processes..."
LangString STOPPING_RUNNING ${LANG_SIMPCHINESE} "正在停止运行中的 Berth 进程…"
LangString ADDING_PATH ${LANG_ENGLISH} "Adding Berth CLI directory to user PATH..."
LangString ADDING_PATH ${LANG_SIMPCHINESE} "正在将 Berth CLI 目录加入用户 PATH…"
LangString CHECK_WEBVIEW2 ${LANG_ENGLISH} "WebView2 Runtime was not detected. Berth requires Microsoft Edge WebView2 Runtime to open the desktop window."
LangString CHECK_WEBVIEW2 ${LANG_SIMPCHINESE} "未检测到 Microsoft Edge WebView2 运行时，桌面界面可能无法正常显示。"
LangString LAUNCH_BERTH_TEXT ${LANG_ENGLISH} "Launch Berth"
LangString LAUNCH_BERTH_TEXT ${LANG_SIMPCHINESE} "立即启动 Berth"
LangString KEEP_DATA_NOTE ${LANG_ENGLISH} "User configuration and local data in $LOCALAPPDATA\Berth were preserved."
LangString KEEP_DATA_NOTE ${LANG_SIMPCHINESE} "位于 $LOCALAPPDATA\Berth 的个人配置与本地数据已保留。"

Function StrContains
  Exch $R1 ; needle
  Exch
  Exch $R2 ; haystack
  Push $R3
  Push $R4
  Push $R5
  StrLen $R3 $R1
  StrCpy $R4 0
  ${Do}
    StrCpy $R5 $R2 $R3 $R4
    ${If} $R5 == $R1
      StrCpy $R1 1
      ${Break}
    ${EndIf}
    ${If} $R5 == ""
      StrCpy $R1 0
      ${Break}
    ${EndIf}
    IntOp $R4 $R4 + 1
  ${Loop}
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Exch $R1
FunctionEnd

Function AddToUserPath
  Exch $0 ; dir to add
  Push $1
  Push $2
  Push $3
  StrCpy $3 0
  ReadRegStr $1 HKCU "${USER_ENV_REG_KEY}" "Path"
  ${If} $1 == ""
    WriteRegExpandStr HKCU "${USER_ENV_REG_KEY}" "Path" "$0"
    StrCpy $3 1
  ${Else}
    Push ";$1;"
    Push ";$0;"
    Call StrContains
    Pop $2
    ${If} $2 == 0
      StrCpy $1 "$1;$0"
      WriteRegExpandStr HKCU "${USER_ENV_REG_KEY}" "Path" "$1"
      StrCpy $3 1
    ${EndIf}
  ${EndIf}
  ${If} $3 == 1
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=2000
  ${EndIf}
  StrCpy $0 $3
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function un.RemoveDirFromPath
  Exch $0 ; dir to remove
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  ReadRegStr $1 HKCU "${USER_ENV_REG_KEY}" "Path"
  ${If} $1 != ""
    StrCpy $2 "" ; new path
    StrCpy $3 "$1;" ; cursor buffer
    ${DoWhile} $3 != ""
      StrCpy $4 ""
      ${Do}
        StrCpy $5 $3 1
        ${If} $5 == ""
        ${OrIf} $5 == ";"
          StrCpy $3 $3 "" 1
          ${Break}
        ${EndIf}
        StrCpy $4 "$4$5"
        StrCpy $3 $3 "" 1
      ${Loop}
      ${If} $4 != ""
      ${AndIf} $4 != $0
        ${If} $2 == ""
          StrCpy $2 "$4"
        ${Else}
          StrCpy $2 "$2;$4"
        ${EndIf}
      ${EndIf}
    ${Loop}
    WriteRegExpandStr HKCU "${USER_ENV_REG_KEY}" "Path" "$2"
    SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=2000
  ${EndIf}
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function .onInit
  !if "${ARG_ARCH}" == "amd64"
    ${IfNot} ${RunningX64}
      MessageBox MB_OK|MB_ICONSTOP "$(ARCH_UNSUPPORTED)"
      Abort
    ${EndIf}
  !endif
FunctionEnd

Section "Berth" SecMain
  SetShellVarContext current

  DetailPrint "$(STOPPING_RUNNING)"
  nsExec::ExecToStack 'taskkill /IM berth.exe /T'
  Pop $0
  Pop $1
  Sleep 400
  nsExec::ExecToStack 'taskkill /F /IM berth.exe /T'
  Pop $0
  Pop $1
  Sleep 300

  SetOutPath "$INSTDIR"
  File "/oname=berth.exe" "${ARG_EXE_PATH}"
  File "/oname=berth.com" "${ARG_COM_PATH}"

  ; Warn softly if WebView2 Runtime is missing
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  ${EndIf}
  ${If} $0 == ""
    DetailPrint "$(CHECK_WEBVIEW2)"
  ${EndIf}

  ReadRegStr $3 HKCU "${UNINST_REG_KEY}" "InstallLocation"
  ClearErrors
  ReadRegDWORD $4 HKCU "${UNINST_REG_KEY}" "PathAdded"
  ${If} ${Errors}
    StrCpy $4 0
  ${EndIf}

  DetailPrint "$(ADDING_PATH)"
  Push "$INSTDIR"
  Call AddToUserPath
  Pop $2
  ${If} $2 != 1
  ${AndIf} $3 == "$INSTDIR"
  ${AndIf} $4 == 1
    StrCpy $2 1
  ${EndIf}

  CreateShortcut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$INSTDIR\berth.exe" "" "$INSTDIR\berth.exe" 0
  CreateShortcut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\berth.exe" "" "$INSTDIR\berth.exe" 0

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayVersion" "${ARG_VERSION}"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "URLInfoAbout" "${PRODUCT_WEB_SITE}"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "DisplayIcon" "$INSTDIR\berth.exe"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_REG_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_REG_KEY}" "PathAdded" $2
  WriteRegDWORD HKCU "${UNINST_REG_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_REG_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current

  nsExec::ExecToStack 'taskkill /IM berth.exe /T'
  Pop $0
  Pop $1
  Sleep 400
  nsExec::ExecToStack 'taskkill /F /IM berth.exe /T'
  Pop $0
  Pop $1
  Sleep 300

  ClearErrors
  ReadRegDWORD $0 HKCU "${UNINST_REG_KEY}" "PathAdded"
  ${IfNot} ${Errors}
  ${AndIf} $0 == 1
    Push "$INSTDIR"
    Call un.RemoveDirFromPath
  ${EndIf}

  Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Berth"
  DeleteRegKey HKCU "${UNINST_REG_KEY}"

  Delete "$INSTDIR\berth.exe"
  Delete "$INSTDIR\berth.com"
  Delete "$INSTDIR\uninstall.exe"
  Delete "$INSTDIR\berth.exe.old.*"
  Delete "$INSTDIR\berth.exe.bak"
  Delete "$INSTDIR\berth.com.old.*"
  Delete "$INSTDIR\berth.com.bak"
  RMDir "$INSTDIR"

  DetailPrint "$(KEEP_DATA_NOTE)"
SectionEnd
