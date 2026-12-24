"""The client under test: the built program, an engine folder with it and how to run it.

The program is rebuilt when a source is newer: tests never run a stale client.
"""
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
WINDOWS = os.name == 'nt'
sys.path.insert(0, str(ROOT / 'client'))
import build as client_build  # noqa: E402

# Where an engine folder has the client of this system.
PROGRAM = client_build.program().relative_to(ROOT).as_posix()
# What an installed engine consists of besides server/ and templates/.
ENGINE_FILES = ('install.sh', 'install.ps1', 'projects.sh', 'projects.ps1',
                'scripts/skillarium.sh', 'scripts/skillarium.ps1', 'scripts/setup-client.sh', 'scripts/setup-client.ps1',
                'scripts/sync-hidden.vbs', 'scripts/update-hidden.vbs', PROGRAM)


def build():
    folder = ROOT / 'client'
    sources = [folder / 'Cargo.toml', folder / 'Cargo.lock', *(folder / 'src').glob('*.rs')]
    program = ROOT / PROGRAM
    if not program.is_file() or program.stat().st_mtime < max(item.stat().st_mtime for item in sources):
        client_build.build()


build()


def copy_engine(folder, builtin=False):
    """An engine folder of its own, as an installed release has it (built-in skills only on request)."""
    for relative in ENGINE_FILES:
        (folder / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / relative, folder / relative)
    if builtin:
        shutil.copytree(ROOT / 'client' / 'skills', folder / 'client' / 'skills')
    return folder


def command(engine, *args):
    """Runs the client of an engine folder directly, without the PowerShell or Bash launcher."""
    return [str(engine / PROGRAM), *(str(arg) for arg in args)]


def installer(engine, mode, *args, library=None):
    """The hourly run and the update commands: mode is sync, link, install, status, review, ..."""
    flag = {'sync': '--sync-only', 'link': '--link-only'}.get(mode, '--' + mode)
    return command(engine, 'legacy-install', *(['--library', library] if library else []), flag, *args)


def projects(engine, *args, library=None):
    return command(engine, 'projects', *(['--library', library] if library else []), *args)


def stand_in(engine):
    """Puts a program in place of the client of an engine: it writes the arguments it was given,
    as JSON, to the file RECEIVED or, in base64, to standard output, and ends with code 7."""
    program = engine / PROGRAM
    program.parent.mkdir(parents=True, exist_ok=True)
    program.unlink(missing_ok=True)
    if not WINDOWS:
        program.write_text(f"""#!{sys.executable}
import base64, json, os, sys
passed = os.environ.get('SKILLARIUM_ARGUMENTS') or json.dumps(sys.argv[1:])
if 'RECEIVED' in os.environ:
    open(os.environ['RECEIVED'], 'w', encoding='utf-8').write(passed)
else:
    print(base64.b64encode(passed.encode()).decode())
sys.exit(7)
""", encoding='utf-8')
        program.chmod(0o755)
        return
    source = """using System; using System.IO; using System.Text;
public class Program { public static int Main(string[] args) {
    string passed = Environment.GetEnvironmentVariable("SKILLARIUM_ARGUMENTS");
    if (passed == null) passed = new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(args);
    string file = Environment.GetEnvironmentVariable("RECEIVED");
    if (file != null) File.WriteAllText(file, passed);
    else Console.WriteLine(Convert.ToBase64String(Encoding.UTF8.GetBytes(passed)));
    return 7;
} }"""
    script = ('Add-Type -TypeDefinition $env:SOURCE -OutputAssembly $env:PROGRAM -OutputType ConsoleApplication '
              '-ReferencedAssemblies System.Web.Extensions')
    subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], check=True, capture_output=True,
                   env=dict(os.environ, SOURCE=source, PROGRAM=str(program)))
