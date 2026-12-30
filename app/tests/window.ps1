# Does with the window of the app what a person does, and prints what is left of it on the screen:
# shown, maximized, minimized or hidden, and "icon" when its icon is next to the clock or behind the
# arrow; "perhaps icon" when Windows does not tell.
param([Parameter(Mandatory)][int]$Id, [ValidateSet('look', 'close', 'minimize', 'maximize', 'open')][string]$Do = 'look')
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AppWindow {
  delegate bool Each(IntPtr window, IntPtr argument);
  [StructLayout(LayoutKind.Sequential)] struct Icon { public int Size; public IntPtr Window; public uint Id; public Guid Guid; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr argument);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr window);
  [DllImport("shell32.dll")] static extern int Shell_NotifyIconGetRect(ref Icon icon, out Rect rect);
  const uint WM_CLOSE = 0x10, WM_COMMAND = 0x111, WM_SYSCOMMAND = 0x112;
  const int SC_MINIMIZE = 0xF020, SC_MAXIMIZE = 0xF030;
  // From the crates tray-icon and muda: the hidden window of the icon, the number of the icon and
  // the one of the first item in its menu. A click cannot be sent: behind the arrow, where Windows
  // puts a new icon, the crate takes none while the arrow is closed.
  const string TRAY = "tray_icon_app";
  const uint ICON = 2;
  const int OPEN = 1000;

  // Not every window of the process: `taskkill` also asks the hidden one of its event loop, and
  // without that one the app never ends: https://github.com/tauri-apps/tao/issues/1467
  static IntPtr Find(uint id, Func<IntPtr, bool> wanted) {
    var found = IntPtr.Zero;
    EnumWindows((window, argument) => {
      uint process;
      GetWindowThreadProcessId(window, out process);
      if (process != id || !wanted(window)) return true;
      found = window;
      return false;
    }, IntPtr.Zero);
    return found;
  }
  static string Text(Func<IntPtr, StringBuilder, int, int> read, IntPtr window) {
    var text = new StringBuilder(256);
    read(window, text, 256);
    return text.ToString();
  }

  public static string Do(uint id, string action) {
    var window = Find(id, item => Text(GetWindowText, item).StartsWith("Skillarium "));
    var tray = Find(id, item => Text(GetClassName, item) == TRAY);
    if (action == "close") PostMessage(window, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
    if (action == "minimize") PostMessage(window, WM_SYSCOMMAND, (IntPtr)SC_MINIMIZE, IntPtr.Zero);
    if (action == "maximize") PostMessage(window, WM_SYSCOMMAND, (IntPtr)SC_MAXIMIZE, IntPtr.Zero);
    if (action == "open") PostMessage(tray, WM_COMMAND, (IntPtr)OPEN, IntPtr.Zero);
    var icon = new Icon { Window = tray, Id = ICON };
    icon.Size = Marshal.SizeOf(icon);
    var rect = new Rect();
    var state = !IsWindowVisible(window) ? "hidden" : IsIconic(window) ? "minimized" : IsZoomed(window) ? "maximized" : "shown";
    // Windows 11 has a place for an icon on the screen and an empty one for a hidden icon. Windows 10
    // answers S_FALSE and the place of the arrow for both while the arrow is closed.
    var answer = tray == IntPtr.Zero ? -1 : Shell_NotifyIconGetRect(ref icon, out rect);
    if (answer < 0 || rect.Right <= rect.Left) return state;
    return answer == 0 ? state + " icon" : state + " perhaps icon";
  }
}
'@
[AppWindow]::Do($Id, $Do)
