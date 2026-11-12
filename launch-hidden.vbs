' Compatibility alias for the canonical V2 launcher; no visible console.
Dim sh, fso, root
Set sh = CreateObject("Wscript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & root & "\start-studio.ps1""", 0, False
