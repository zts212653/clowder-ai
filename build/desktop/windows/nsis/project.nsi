Unicode true

; Solid LZMA with a 64 MB dictionary deduplicates shared Go runtime/SQLite/webdist
; blocks across clowder-desktop.exe and clowder.exe (~45 MB -> ~21 MB installer).
SetCompressor /SOLID lzma
SetCompressorDictSize 64

!define INFO_PROJECTNAME    "Clowder-AI"
!define INFO_COMPANYNAME    "Clowder AI"
!define INFO_PRODUCTNAME    "Clowder AI"
!ifndef INFO_PRODUCTVERSION
    !define INFO_PRODUCTVERSION "2.1.5"
!endif
!define INFO_COPYRIGHT      "Copyright © 2026 Clowder AI"
!define PRODUCT_EXECUTABLE  "clowder-desktop.exe"
!define UNINST_KEY_NAME     "ClowderAI"
!define WAILS_INSTALL_SCOPE "user"

!include "wails_tools.nsh"

VIProductVersion "${INFO_PRODUCTVERSION}.0"
VIFileVersion    "${INFO_PRODUCTVERSION}.0"

VIAddVersionKey "CompanyName"     "${INFO_COMPANYNAME}"
VIAddVersionKey "FileDescription" "${INFO_PRODUCTNAME} Installer"
VIAddVersionKey "ProductVersion"  "${INFO_PRODUCTVERSION}"
VIAddVersionKey "FileVersion"     "${INFO_PRODUCTVERSION}"
VIAddVersionKey "LegalCopyright"  "${INFO_COPYRIGHT}"
VIAddVersionKey "ProductName"     "${INFO_PRODUCTNAME}"

ManifestDPIAware true

!include "MUI.nsh"

!define MUI_ICON "..\icon.ico"
!define MUI_UNICON "..\icon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT_EXECUTABLE}"

!insertmacro MUI_PAGE_WELCOME
Var ExistingInstallFound
Var DirTopText
Var AutoCloseTried
!define MUI_PAGE_CUSTOMFUNCTION_PRE DirectoryPre
!define MUI_DIRECTORYPAGE_TEXT_TOP "$DirTopText"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString UpgradeDir ${LANG_SIMPCHINESE} "已检测到现有安装，默认在原目录覆盖更新。若改选其他目录，原目录中的文件会保留，快捷方式和卸载入口将指向新目录。"
LangString UpgradeDir ${LANG_ENGLISH} "Setup found an existing installation and will update it in place by default. If you choose another folder, the old files will remain. Shortcuts and the uninstall entry will point to the new folder."
LangString NewDir ${LANG_SIMPCHINESE} "Clowder AI 将安装到下列文件夹。如需更改位置，请单击“浏览”。单击“安装”开始安装。"
LangString NewDir ${LANG_ENGLISH} "Setup will install Clowder AI in the following folder. To choose a different folder, click Browse. Click Install to start the installation."
LangString ^FileError_NoIgnore ${LANG_SIMPCHINESE} "无法写入文件：$0。若文件被占用，请从系统托盘退出 Clowder AI，并结束正在运行的 clowder 命令。单击“重试”继续，或单击“取消”中止安装。"
LangString ^FileError_NoIgnore ${LANG_ENGLISH} "Cannot write to the file: $0. If the file is in use, exit Clowder AI from the system tray and stop any running clowder commands. Click Retry to continue or Cancel to stop installation."
LangString CloseRunningPrompt ${LANG_SIMPCHINESE} "检测到文件正被占用：$0。继续安装将自动关闭正在运行的 Clowder AI，并可能中断正在进行的对话。$\r$\n$\r$\n是否自动关闭并继续覆盖安装？"
LangString CloseRunningPrompt ${LANG_ENGLISH} "The file is currently in use: $0. Continuing will close Clowder AI and may interrupt active conversations.$\r$\n$\r$\nAutomatically close it and continue installing?"
LangString ClosingRunning ${LANG_SIMPCHINESE} "正在关闭运行中的 Clowder AI…"
LangString ClosingRunning ${LANG_ENGLISH} "Closing running Clowder AI…"

Function DirectoryPre
    StrCpy $DirTopText "$(NewDir)"
    ${If} $ExistingInstallFound == 1
        StrCpy $DirTopText "$(UpgradeDir)"
    ${EndIf}
FunctionEnd

AllowSkipFiles off
Name "${INFO_PRODUCTNAME}"
!ifndef ARG_OUTFILE
    !define ARG_OUTFILE "..\..\..\..\bin\Clowder-AI-${ARCH}-installer.exe"
!endif
OutFile "${ARG_OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\ClowderAI"
ShowInstDetails show

Function .onInit
    !insertmacro wails.checkArchitecture
    ; NSIS strips /D= from $CMDLINE, even when it names the default directory.
    StrCmp $INSTDIR "$LOCALAPPDATA\Programs\ClowderAI" 0 done
    System::Call 'kernel32::GetCommandLine()t.r0'
    ${GetOptionsS} "$0" " /D=" $1
    IfErrors detect done

detect:
    SetRegView 64
    ReadRegStr $1 HKCU "${UNINST_KEY}" "InstallLocation"
    ${If} $1 == ""
        ReadRegStr $0 HKCU "${UNINST_KEY}" "DisplayIcon"
        ${GetParent} "$0" $1
    ${EndIf}
    SetRegView lastused
    StrCmp $1 "" done
    StrLen $0 $1
    ${If} $0 > 3
        StrCpy $0 $1 1 -1
        ${If} $0 == "\"
            StrCpy $1 $1 -1
        ${EndIf}
    ${EndIf}
    IfFileExists "$1\${PRODUCT_EXECUTABLE}" 0 done
    StrCpy $INSTDIR $1
    StrCpy $ExistingInstallFound 1
done:
FunctionEnd

!macro CheckWritable file
    StrCpy $0 "$INSTDIR\${file}"
    ${If} ${FileExists} "$0"
        ClearErrors
        FileOpen $R0 "$0" a
        IfErrors unavailable
        FileClose $R0
    ${EndIf}
!macroend

Function CloseRunningProcesses
    InitPluginsDir
    File "/oname=$PLUGINSDIR\close_running.ps1" "close_running.ps1"
    System::Call 'kernel32::SetEnvironmentVariable(t "CLOWDER_INSTDIR", t "$INSTDIR")'
    ${If} ${FileExists} "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
        StrCpy $R1 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    ${Else}
        StrCpy $R1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ${EndIf}
    nsExec::Exec '"$R1" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$PLUGINSDIR\close_running.ps1"'
    Pop $R2
    System::Call 'kernel32::SetEnvironmentVariable(t "CLOWDER_INSTDIR", p 0)'
FunctionEnd

Section
    StrCpy $AutoCloseTried 0
retry:
    !insertmacro CheckWritable "${PRODUCT_EXECUTABLE}"
    !ifdef ARG_CLI_BINARY
        !insertmacro CheckWritable "clowder.exe"
    !endif
    Goto install
unavailable:
    IfSilent cancel
    ${If} $AutoCloseTried == 0
        MessageBox MB_YESNO|MB_ICONEXCLAMATION "$(CloseRunningPrompt)" IDYES close_running
        Goto cancel
    ${EndIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(^FileError_NoIgnore)" IDRETRY retry
cancel:
    SetErrorLevel 66
    Abort
close_running:
    StrCpy $AutoCloseTried 1
    DetailPrint "$(ClosingRunning)"
    Call CloseRunningProcesses
    Goto retry
install:
    !insertmacro wails.setShellContext
    !insertmacro wails.webview2runtime

    SetOutPath $INSTDIR
    ; Clear any explicit Mandatory Label SACL (e.g. Low or Medium stamped by older
    ; installers) so executables inherit the caller's integrity level instead of
    ; being capped below an elevated Explorer (UIPI blocks tray icon and badge).
    ; SE_FILE_OBJECT = 1, LABEL_SECURITY_INFORMATION = 0x10.
    System::Call 'advapi32::SetNamedSecurityInfoW(w "$INSTDIR", i 1, i 0x10, p 0, p 0, p 0, p 0) i.r0'
    !insertmacro wails.files
    !ifdef ARG_CLI_BINARY
        File "/oname=clowder.exe" "${ARG_CLI_BINARY}"
    !endif
    !ifdef ARG_BUNDLED_PLUGINS_DIR
        RMDir /r "$INSTDIR\bundled-plugins"
        SetOutPath "$INSTDIR\bundled-plugins"
        File /r "${ARG_BUNDLED_PLUGINS_DIR}\*.*"
        SetOutPath $INSTDIR
    !endif
    System::Call 'advapi32::SetNamedSecurityInfoW(w "$INSTDIR\${PRODUCT_EXECUTABLE}", i 1, i 0x10, p 0, p 0, p 0, p 0) i.r0'
    !ifdef ARG_CLI_BINARY
        System::Call 'advapi32::SetNamedSecurityInfoW(w "$INSTDIR\clowder.exe", i 1, i 0x10, p 0, p 0, p 0, p 0) i.r0'
    !endif

    CreateShortcut "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"
    CreateShortCut "$DESKTOP\${INFO_PRODUCTNAME}.lnk" "$INSTDIR\${PRODUCT_EXECUTABLE}"
    ; Refresh Explorer's icon cache after overwriting the executable and shortcuts.
    ; SHCNE_ASSOCCHANGED = 0x08000000, SHCNF_IDLIST = 0x0000.
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'

    !insertmacro wails.writeUninstaller
SectionEnd

Section "uninstall"
    !insertmacro wails.setShellContext

    Delete "$INSTDIR\${PRODUCT_EXECUTABLE}"
    !ifdef ARG_CLI_BINARY
        Delete "$INSTDIR\clowder.exe"
    !endif
    !ifdef ARG_BUNDLED_PLUGINS_DIR
        RMDir /r "$INSTDIR\bundled-plugins"
    !endif

    Delete "$SMPROGRAMS\${INFO_PRODUCTNAME}.lnk"
    Delete "$DESKTOP\${INFO_PRODUCTNAME}.lnk"

    !insertmacro wails.deleteUninstaller
    RMDir "$INSTDIR"
SectionEnd
