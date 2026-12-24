"""Runs a command at a real terminal and types into it, like a person answering a prompt.

run(command, env, answer) returns (exit code, everything the terminal showed). Linux uses a
pseudo-terminal; on Windows this file starts itself in a hidden console window of its own,
puts key events into its input and reads its screen.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

PROMPT = 'Token: '
LIMIT = 60


def run(command, env, answer):
    if os.name != 'nt':
        return run_pty(command, env, answer)
    with tempfile.TemporaryDirectory(prefix='skillarium console ') as folder:
        result = Path(folder) / 'result.json'
        startup = subprocess.STARTUPINFO(dwFlags=subprocess.STARTF_USESHOWWINDOW, wShowWindow=0)
        subprocess.run([sys.executable, __file__, str(result), answer, *command], env=env, startupinfo=startup,
                       creationflags=subprocess.CREATE_NEW_CONSOLE, timeout=LIMIT + 30)
        return tuple(json.loads(result.read_text(encoding='utf-8')))


def run_pty(command, env, answer):
    import pty
    pid, terminal = pty.fork()
    if pid == 0:
        os.execvpe(command[0], command, env)
    shown, typed, deadline = b'', False, time.monotonic() + LIMIT
    while time.monotonic() < deadline:
        try:
            chunk = os.read(terminal, 4096)
        except OSError:  # the program closed the terminal
            break
        if not chunk:
            break
        shown += chunk
        if not typed and PROMPT.encode() in shown:
            os.write(terminal, answer.encode() + b'\r')
            typed = True
    _, status = os.waitpid(pid, 0)
    return os.waitstatus_to_exitcode(status), shown.decode('utf-8', 'replace')


def console_child(result, answer, command):
    import ctypes
    from ctypes import wintypes

    class Key(ctypes.Structure):
        _fields_ = [('type', wintypes.WORD), ('down', wintypes.BOOL), ('repeat', wintypes.WORD), ('key', wintypes.WORD),
                    ('scan', wintypes.WORD), ('letter', wintypes.WCHAR), ('state', wintypes.DWORD)]

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.WriteConsoleInputW.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD, wintypes.LPVOID]
    kernel.ReadConsoleOutputCharacterW.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID]
    keyboard, screen = (kernel.CreateFileW(name, 0xC0000000, 3, None, 3, 0, None) for name in ('CONIN$', 'CONOUT$'))

    def shown():
        # The console is new, so everything shown is at the top of its buffer.
        buffer, count = ctypes.create_unicode_buffer(16000), wintypes.DWORD()
        kernel.ReadConsoleOutputCharacterW(screen, buffer, 16000, 0, ctypes.byref(count))
        return buffer.value[:count.value]

    child = subprocess.Popen(command)
    typed, deadline = False, time.monotonic() + LIMIT
    while child.poll() is None:
        if time.monotonic() > deadline:
            child.kill()
        if not typed and PROMPT.strip() in shown():
            time.sleep(0.5)  # the prompt is printed before the echo is off
            for letter in answer + '\r':
                keys = (Key * 2)(*(Key(1, down, 1, 13 if letter == '\r' else 0, 0, letter, 0) for down in (1, 0)))
                kernel.WriteConsoleInputW(keyboard, keys, 2, ctypes.byref(wintypes.DWORD()))
            typed = True
        time.sleep(0.05)
    Path(result).write_text(json.dumps([child.returncode, shown()]), encoding='utf-8')


if __name__ == '__main__':
    console_child(sys.argv[1], sys.argv[2], sys.argv[3:])
