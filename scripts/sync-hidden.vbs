Option Explicit
' Hourly synchronization (task AgentSkills-Hourly-*), run through current\scripts. A console
' created hidden from the start, unlike powershell.exe -WindowStyle Hidden, never flashes.
' The argument is a library that is not a connected one; the client knows the others.
Dim shell, files, engine, command
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
engine = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
command = """" & engine & "\client\dist\skillarium.exe"" legacy-install --sync-only"
If WScript.Arguments.Count > 0 Then command = command & " --library """ & WScript.Arguments(0) & """"
shell.CurrentDirectory = engine
' Preserve the result for Task Scheduler.
WScript.Quit shell.Run(command, 0, True)
