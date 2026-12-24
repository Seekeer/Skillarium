Option Explicit
' Hourly self-update (task Skillarium-Update-*, skillarium enable-updates), run through
' current\scripts, so each run takes the engine installed last. See sync-hidden.vbs.
Dim shell, files, engine
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
engine = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
shell.CurrentDirectory = engine
' Preserve the result for Task Scheduler.
WScript.Quit shell.Run(Client(engine) & " self-update", 0, True)

Function Client(engine)
    Dim pin, node
    pin = files.OpenTextFile(engine & "\client\runtime.txt").ReadLine
    node = files.GetParentFolderName(engine) & "\runtime\" & Replace(pin, "node ", "node-v") & "\node.exe"
    If files.FileExists(node) Then
        Client = """" & node & """ """ & engine & "\client\dist\skillarium.cjs"""
    Else
        ' Only after a first installation that could not bring Node.js: the launcher downloads it.
        Client = """" & shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe") & _
            """ -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & engine & "\scripts\skillarium.ps1"""
    End If
End Function
