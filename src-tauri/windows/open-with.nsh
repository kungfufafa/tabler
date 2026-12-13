!include "LogicLib.nsh"

; Reuse the MSI ProgIDs that Windows users may have chosen as their defaults.
!macro TablerRegisterOpenWithType CLASSES EXT DESCRIPTION
  WriteRegStr SHCTX "${CLASSES}\Tabler.${EXT}" "" "${DESCRIPTION}"
  WriteRegStr SHCTX "${CLASSES}\Tabler.${EXT}\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "${CLASSES}\Tabler.${EXT}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "${CLASSES}\.${EXT}\OpenWithProgids" "Tabler.${EXT}" ""
!macroend

!macro TablerRegisterOpenWith CLASSES
  !insertmacro TablerRegisterOpenWithType "${CLASSES}" "sql" "Tabler SQL Script"
  !insertmacro TablerRegisterOpenWithType "${CLASSES}" "db" "Tabler SQLite Database"
  !insertmacro TablerRegisterOpenWithType "${CLASSES}" "sqlite" "Tabler SQLite Database"
  !insertmacro TablerRegisterOpenWithType "${CLASSES}" "sqlite3" "Tabler SQLite Database"
!macroend

!macro TablerUnregisterOpenWithType CLASSES EXT
  ReadRegStr $R0 SHCTX "${CLASSES}\Tabler.${EXT}\shell\open\command" ""
  ${If} $R0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    DeleteRegValue SHCTX "${CLASSES}\.${EXT}\OpenWithProgids" "Tabler.${EXT}"
    DeleteRegKey SHCTX "${CLASSES}\Tabler.${EXT}"
  ${EndIf}
!macroend

!macro TablerRestoreLegacyDefault CLASSES EXT FILECLASS
  ReadRegStr $R1 SHCTX "${CLASSES}\.${EXT}" ""
  ${If} $R1 == "${FILECLASS}"
    ReadRegStr $R1 SHCTX "${CLASSES}\.${EXT}" "${FILECLASS}_backup"
    ${If} $R1 == ""
    ${OrIf} $R1 == "${FILECLASS}"
      DeleteRegValue SHCTX "${CLASSES}\.${EXT}" ""
    ${Else}
      WriteRegStr SHCTX "${CLASSES}\.${EXT}" "" "$R1"
    ${EndIf}
  ${EndIf}
  DeleteRegValue SHCTX "${CLASSES}\.${EXT}" "${FILECLASS}_backup"
!macroend

; An in-place update replaces the legacy uninstaller without running it. Restore its saved
; defaults only while the old ProgID still belongs to this installation and is the default.
!macro TablerUnregisterLegacyAssociations CLASSES
  ReadRegStr $R0 SHCTX "${CLASSES}\SQL Script\shell\open\command" ""
  ${If} $R0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    !insertmacro TablerRestoreLegacyDefault "${CLASSES}" "sql" "SQL Script"
    DeleteRegKey SHCTX "${CLASSES}\SQL Script"
  ${EndIf}

  ReadRegStr $R0 SHCTX "${CLASSES}\SQLite Database\shell\open\command" ""
  ${If} $R0 == '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    !insertmacro TablerRestoreLegacyDefault "${CLASSES}" "db" "SQLite Database"
    !insertmacro TablerRestoreLegacyDefault "${CLASSES}" "sqlite" "SQLite Database"
    !insertmacro TablerRestoreLegacyDefault "${CLASSES}" "sqlite3" "SQLite Database"
    DeleteRegKey SHCTX "${CLASSES}\SQLite Database"
  ${EndIf}
!macroend

!macro TablerUnregisterOpenWith CLASSES
  Push $R0
  Push $R1
  !insertmacro TablerUnregisterOpenWithType "${CLASSES}" "sql"
  !insertmacro TablerUnregisterOpenWithType "${CLASSES}" "db"
  !insertmacro TablerUnregisterOpenWithType "${CLASSES}" "sqlite"
  !insertmacro TablerUnregisterOpenWithType "${CLASSES}" "sqlite3"
  !insertmacro TablerUnregisterLegacyAssociations "${CLASSES}"
  Pop $R1
  Pop $R0
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro TablerRegisterOpenWith "Software\Classes"
  !insertmacro UPDATEFILEASSOC
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro TablerUnregisterOpenWith "Software\Classes"
  !insertmacro UPDATEFILEASSOC
!macroend
