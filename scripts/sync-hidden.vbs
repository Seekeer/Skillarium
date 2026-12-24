Option Explicit
' Hourly synchronization (task AgentSkills-Hourly-*), run through current\scripts. A console
' created hidden from the start, unlike powershell.exe -WindowStyle Hidden, never flashes.
' The argument is a library that is not a connected one; the client knows the others.
Dim shell, files, engine, command
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
engine = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
command = Client(engine) & " legacy-install --sync-only"
If WScript.Arguments.Count > 0 Then command = command & " --library """ & WScript.Arguments(0) & """"
shell.CurrentDirectory = engine
' Preserve the result for Task Scheduler.
WScript.Quit shell.Run(command, 0, True)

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
