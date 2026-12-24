"""The client under test: the built bundle, an engine folder with it and how to run it.

SKILLARIUM_NODE names the Node.js of every run, so no test downloads one (tests/test_runtime.py
covers that). The bundle is rebuilt when a source is newer: tests never run a stale client.
"""
import os
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parents[1]
WINDOWS = os.name == 'nt'
DIST = ROOT / 'client' / 'dist'
NODE = os.environ.get('SKILLARIUM_NODE') or shutil.which('node')
# What an installed engine consists of besides server/ and templates/.
ENGINE_FILES = ('install.sh', 'install.ps1', 'projects.sh', 'projects.ps1',
                'scripts/skillarium.sh', 'scripts/skillarium.ps1', 'scripts/setup-client.sh', 'scripts/setup-client.ps1',
                'scripts/sync-hidden.vbs', 'scripts/update-hidden.vbs',
                'client/runtime.txt', 'client/dist/skillarium.cjs', 'client/dist/flock')


def build():
    sources = [ROOT / 'client' / 'build.mjs', *(ROOT / 'client' / 'src').glob('*.ts')]
    bundle = DIST / 'skillarium.cjs'
    if bundle.is_file() and bundle.stat().st_mtime >= max(item.stat().st_mtime for item in sources):
        return
    if not NODE:
        raise RuntimeError('The client is not built and there is no node in PATH')
    subprocess.run([NODE, str(ROOT / 'client' / 'build.mjs')], check=True, stdout=subprocess.DEVNULL)


build()
os.environ['SKILLARIUM_NODE'] = NODE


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
    return [NODE, str(engine / 'client' / 'dist' / 'skillarium.cjs'), *(str(arg) for arg in args)]


def installer(engine, mode, *args, library=None):
    """The hourly run and the update commands: mode is sync, link, install, status, review, ..."""
    flag = {'sync': '--sync-only', 'link': '--link-only'}.get(mode, '--' + mode)
    return command(engine, 'legacy-install', *(['--library', library] if library else []), flag, *args)


def projects(engine, *args, library=None):
    return command(engine, 'projects', *(['--library', library] if library else []), *args)
