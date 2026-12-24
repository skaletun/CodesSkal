; ============================================================================
; CodesSkal · custom Windows installer (NSIS / electron-builder)
; Warm-paper Skaldraft welcome & finish pages drawn by nsDialogs, a custom
; branded header for the progress page, and a custom uninstaller sidebar.
; Per-user installation (no UAC prompt); the package directory is chosen on
; the branded welcome page instead of the stock NSIS directory wizard page.
; ============================================================================
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

!define MUI_BGCOLOR 0xE0EAEF
!define MUI_TEXTCOLOR 0x1A1F21
!define MUI_PROGRESSBAR colored

; Force per-user installation: the stock multi-user selection page is skipped
; automatically by multiUserUi.nsh when this flag is set.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifndef BUILD_UNINSTALLER

  Var SkaldPathEdit
  Var SkaldBrowseBtn
  Var SkaldRunCheckbox

  !macro customWelcomePage
    Page custom SkaldWelcomeCreate SkaldWelcomeLeave
  !macroend

  !macro customFinishPage
    Page custom SkaldFinishCreate SkaldFinishLeave
  !macroend

  Function SkaldWelcomeCreate
    ${If} ${Silent}
      Abort
    ${EndIf}
    InitPluginsDir
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}
    File /oname=$PLUGINSDIR\skald-welcome.bmp "${PROJECT_DIR}\build\skald-welcome.bmp"
    ${NSD_CreateBitmap} 0 0 496 306 ""
    Pop $0
    ${NSD_SetImage} $0 "$PLUGINSDIR\skald-welcome.bmp" $1

    ${NSD_CreateText} 24 224 350 23 ""
    Pop $SkaldPathEdit
    SendMessage $SkaldPathEdit ${WM_SETTEXT} 0 "STR:$INSTDIR"
    SetCtlColors $SkaldPathEdit 0x1A1F21 0xFBF8F3

    ${NSD_CreateButton} 384 224 90 23 "Обзор…"
    Pop $SkaldBrowseBtn
    ${NSD_OnClick} $SkaldBrowseBtn SkaldBrowseClick

    GetDlgItem $0 $HWNDPARENT 1
    ${If} $0 != 0
      SendMessage $0 ${WM_SETTEXT} 0 "STR:Установить"
    ${EndIf}
    GetDlgItem $0 $HWNDPARENT 2
    ${If} $0 != 0
      SendMessage $0 ${WM_SETTEXT} 0 "STR:Отмена"
    ${EndIf}
  FunctionEnd

  Function SkaldBrowseClick
    nsDialogs::SelectFolderDialog "Выберите папку для установки CodesSkal" "$INSTDIR"
    Pop $0
    ${If} $0 != error
    ${AndIf} $0 != ""
      StrCpy $INSTDIR $0
      SendMessage $SkaldPathEdit ${WM_SETTEXT} 0 "STR:$INSTDIR"
    ${EndIf}
  FunctionEnd

  Function SkaldWelcomeLeave
    ${NSD_GetText} $SkaldPathEdit $0
    ${If} $0 == ""
      MessageBox MB_OK|MB_ICONEXCLAMATION "Укажите папку установки CodesSkal."
      Abort
    ${EndIf}
    StrCpy $INSTDIR $0
    ; Strip a trailing backslash, but keep a drive root like C:\ intact.
    StrCpy $1 $INSTDIR 1 -1
    StrCpy $2 $INSTDIR 1 -2
    ${If} $1 == "\"
    ${AndIf} $2 != ":"
      StrCpy $INSTDIR $INSTDIR -1
    ${EndIf}
  FunctionEnd

  Function SkaldFinishCreate
    ${If} ${Silent}
      Abort
    ${EndIf}
    InitPluginsDir
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}
    File /oname=$PLUGINSDIR\skald-finish.bmp "${PROJECT_DIR}\build\skald-finish.bmp"
    ${NSD_CreateBitmap} 0 0 496 306 ""
    Pop $0
    ${NSD_SetImage} $0 "$PLUGINSDIR\skald-finish.bmp" $1

    ${NSD_CreateCheckbox} 24 280 420 16 "Запустить CodesSkal"
    Pop $SkaldRunCheckbox
    ${NSD_Check} $SkaldRunCheckbox
    SetCtlColors $SkaldRunCheckbox 0x1A1F21 0xE0EAEF

    GetDlgItem $0 $HWNDPARENT 1
    ${If} $0 != 0
      SendMessage $0 ${WM_SETTEXT} 0 "STR:Завершить"
    ${EndIf}
    GetDlgItem $0 $HWNDPARENT 3
    ${If} $0 != 0
      EnableWindow $0 0
    ${EndIf}
    GetDlgItem $0 $HWNDPARENT 2
    ${If} $0 != 0
      ShowWindow $0 ${SW_HIDE}
    ${EndIf}
  FunctionEnd

  Function SkaldFinishLeave
    ${NSD_GetState} $SkaldRunCheckbox $0
    ${If} $0 == ${BST_CHECKED}
      Call StartApp
    ${EndIf}
  FunctionEnd

  Function StartApp
    ; Per-user installer already runs without elevation, so a plain ExecShell is enough.
    ; (Avoids expanding electron-builder's isUpdated/StdUtils macros before the plugin dir is registered.)
    ExecShell "open" "$INSTDIR\CodesSkal.exe"
  FunctionEnd

!endif
