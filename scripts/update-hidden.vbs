Option Explicit
' Hourly self-update (task Skillarium-Update-*, skillarium enable-updates), run through
' current\scripts, so each run takes the engine installed last. See sync-hidden.vbs.
Dim shell, files, engine
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
engine = files.GetParentFolderName(files.GetParentFolderName(WScript.ScriptFullName))
' Not the folder of the engine: this run may replace it.
shell.CurrentDirectory = files.GetParentFolderName(engine)
' Preserve the result for Task Scheduler.
WScript.Quit shell.Run("""" & engine & "\client\dist\skillarium.exe"" self-update", 0, True)
