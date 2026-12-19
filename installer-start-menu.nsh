; Start menu: electron-builder puts the shortcut in the MindSuite folder (nsis.menuCategory). Older versions put it at the top
; level, and an upgrade does not always remove that one, so delete it here (after the new shortcut is made).
!macro customInstall
  Delete "$SMPROGRAMS\ScrollMind.lnk"
!macroend
