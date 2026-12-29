# Closes the window of the app as a person does. `taskkill` asks every window of the process,
# also the hidden one of its event loop; without that one the app never ends:
# https://github.com/tauri-apps/tao/issues/1467
param([Parameter(Mandatory)][int]$Id)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AppWindow {
  delegate bool Each(IntPtr window, IntPtr argument);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr argument);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  const uint WM_CLOSE = 0x10;
  public static void Close(uint id) {
    EnumWindows((window, argument) => {
      uint process;
      GetWindowThreadProcessId(window, out process);
      var title = new StringBuilder(256);
      if (process == id && GetWindowText(window, title, 256) > 0 && title.ToString().StartsWith("Skillarium "))
        PostMessage(window, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
  }
}
'@
[AppWindow]::Close($Id)
