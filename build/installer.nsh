; Remove the optional "Open in Axion" Explorer entries when Axion is uninstalled.
!macro customUnInstall
  DeleteRegKey HKCU "Software\Classes\Directory\shell\Axion"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\Axion"
!macroend
