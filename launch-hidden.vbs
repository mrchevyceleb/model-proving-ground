' Windowless launcher for the Proving Ground studio.
' wscript.exe runs this without a console; Run(...,0) hides the cmd+node window too.
Dim sh
Set sh = CreateObject("Wscript.Shell")
sh.CurrentDirectory = "C:\DEV-PROJECTS\personal-projects\model-proving-ground"
sh.Run "cmd /c """"C:\Program Files\nodejs\node.exe"" --experimental-sqlite server.mjs >> studio-hidden.log 2>&1""", 0, False
