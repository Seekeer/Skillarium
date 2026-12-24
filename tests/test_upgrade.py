"""From the engine 0.2.3 through 0.9.0 to the TypeScript client and back.

The engines of tests/old_engine.py update themselves from local releases. After that nothing
is called but the files schedules, the skillarium command and the app before 1.0 know, and
Node.js comes from the same releases, like on a user's machine. 0.2.3 knows nothing of Node.js:
latest.json, all it reads, names 0.9.0 for good, and that one brings Node.js before it switches.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tarfile
import time
import unittest
import zipfile

import client
from client import WINDOWS
from fake_releases import FakeReleases
from fixture import POWERSHELL, TEST_TASK, Library
import old_engine

HAS_OLD_CLIENT = bool(POWERSHELL) if WINDOWS else all(shutil.which(tool) for tool in ('bash', 'jq', 'flock', 'curl'))
BRIDGE = old_engine.BRIDGE
NODE_VERSION = '99.0.0'
BALLAST = os.urandom(500_000)  # something to interrupt a download in


def node_program(folder, version):
    """The Node.js of this computer under another version: small, and there can be two of them."""
    if not WINDOWS:
        return f'#!/bin/sh\n[ "$1" != --version ] || {{ echo v{version}; exit; }}\nexec "{client.NODE}" "$@"\n'.encode()
    program = Path(folder) / f'node {version}.exe'
    source = """using System; using System.Diagnostics;
public class Program { public static int Main(string[] args) {
    if (args.Length == 1 && args[0] == "--version") { Console.WriteLine("v%s"); return 0; }
    string line = Environment.CommandLine;
    int end = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    var node = Process.Start(new ProcessStartInfo(@"%s", end < 0 ? "" : line.Substring(end)) { UseShellExecute = false });
    node.WaitForExit();
    return node.ExitCode;
} }""" % (version, client.NODE)
    script = f"Add-Type -TypeDefinition $env:SOURCE -OutputAssembly '{program}' -OutputType ConsoleApplication"
    subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', script], env=dict(os.environ, SOURCE=source),
                   check=True, capture_output=True)
    return program.read_bytes()


def runtime_archive(version, program):
    """Packed like the archives of nodejs.org."""
    data, name = io.BytesIO(), f'node-v{version}'
    if WINDOWS:
        with zipfile.ZipFile(data, 'w') as archive:
            archive.writestr(f'{name}-win-x64/node.exe', program)
            archive.writestr(f'{name}-win-x64/LICENSE', BALLAST)
        return f'{name}-win-x64.zip', data.getvalue()
    with tarfile.open(fileobj=data, mode='w:gz') as archive:
        for path, content, mode in (('bin/node', program, 0o755), ('LICENSE', BALLAST, 0o644)):
            info = tarfile.TarInfo(f'{name}-linux-x64/{path}')
            info.size, info.mode = len(content), mode
            archive.addfile(info, io.BytesIO(content))
    return f'{name}-linux-x64.tar.gz', data.getvalue()


@unittest.skipUnless(HAS_OLD_CLIENT, 'the client of 0.2.3 needs PowerShell, or Bash with jq, flock and curl')
class UpgradeTests(unittest.TestCase):
    def setUp(self):
        self.lib = Library(self)
        self.lib.register()
        self.clone = self.lib.clone('station', 'station')
        self.releases = FakeReleases(self.lib.root / 'releases')
        self.addCleanup(self.releases.stop)
        # The long name: commands of 0.2.3 fail in a folder with a short one (C:\Users\LONGNA~1).
        self.home = Path(os.path.realpath(self.lib.root)) / 'engine home'
        self.lib.env.update(SKILLARIUM_HOME=str(self.home), SKILLARIUM_BIN=str(self.lib.root / 'bin'), **self.releases.env())
        for name in ('SKILLARIUM_LIBRARY', 'SKILLARIUM_NODE', 'SKILLARIUM_NO_BRIDGE'):
            self.lib.env.pop(name, None)
        self.addCleanup(self.remove_junctions)
        self.use_node(NODE_VERSION)
        self.releases.publish(old_engine.VERSION, files=old_engine.files())
        self.old_bootstrap('install')
        self.configure()
        self.releases.publish(BRIDGE, files=old_engine.files(BRIDGE))

    def use_node(self, version, program=None):
        """The Node.js of the engines published from now on."""
        self.runtime, self.archive = runtime_archive(version, program or node_program(self.lib.root, version))

    def remove_junctions(self):
        for name in ('current', 'current.new'):
            if WINDOWS and os.path.isjunction(self.home / name):
                os.rmdir(self.home / name)

    def publish_new(self, version, served=True, system=None, prerelease=False):
        """The TypeScript client. served: the archive of Node.js in the release; True for the right
        one, None for none. system: the only one there is a Node.js for."""
        node, suffix = self.runtime.removeprefix('node-v').split('-', 1)
        pins = f'node {node}\n{system or suffix} {hashlib.sha256(self.archive).hexdigest()}\n'.encode()
        self.releases.publish(version, prerelease, files=[(path, mode, pins if path == 'client/runtime.txt' else data)
                                                          for path, mode, data in self.releases.files])
        if served:
            self.serve_node(version, self.archive if served is True else served)

    def serve_node(self, version, archive):
        (self.releases.folder / ('v' + version) / self.runtime).write_bytes(archive)

    def runtimes(self):
        folder = self.home / 'runtime'
        return sorted(item.name for item in folder.iterdir()) if folder.is_dir() else []

    def installed(self):
        return sorted(item.name for item in (self.home / 'versions').iterdir())

    def node_downloads(self):
        return [first for name, first in self.releases.ranges if name == self.runtime]

    def update_to_bridge(self):
        self.scheduled('sync-hidden')
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), BRIDGE)

    def configure(self):
        folder = self.lib.home / ('AppData/Roaming/Skillarium' if WINDOWS else '.config/skillarium')
        folder.mkdir(parents=True, exist_ok=True)
        # As setup-client of 0.2.3 writes it.
        config = {'libraries': [{'name': 'library', 'path': str(self.clone), 'url': ''}], 'library': str(self.clone)}
        (folder / 'config.json').write_text(json.dumps(config), encoding='utf-8')

    # --- the ways a machine calls its engine ------------------------------------------------------
    def run_command(self, command, expected=0, environment=None):
        result = subprocess.run(command, env=environment or self.lib.env, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300)
        output = result.stdout + result.stderr
        if expected is not None:
            self.assertEqual(result.returncode, expected, output)
        self.last_stdout = result.stdout
        return output

    def script(self, path, *args, expected=0):
        """A file of the current engine: name without its extension."""
        if WINDOWS:
            return self.run_command([POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
                                     str(path) + '.ps1', *map(str, args)], expected)
        return self.run_command(['bash', str(path) + '.sh', *map(str, args)], expected)

    def old_bootstrap(self, *args):
        folder = self.lib.root / 'bootstrap 0.2.3'
        old_engine.extract(folder)
        self.script(folder / 'scripts' / 'skillarium', *args)

    def skillarium(self, *args, expected=0):
        """The command in PATH, as the first installation wrote it."""
        if WINDOWS:
            return self.run_command(['cmd', '/d', '/c', str(self.home / 'bin' / 'skillarium.cmd'), *args], expected)
        return self.run_command([str(self.lib.root / 'bin' / 'skillarium'), *args], expected)

    def scheduled(self, launcher, expected=0):
        """The action of the hourly task or timer: sync-hidden or update-hidden. It does not know
        where Skillarium is installed but from its own path; only a client before 1.0 has to be told."""
        environment = dict(self.lib.env)
        if (self.home / 'current' / 'client' / 'runtime.txt').is_file():
            del environment['SKILLARIUM_HOME']
        return self.run_scheduled(launcher, expected, environment)

    def run_scheduled(self, launcher, expected, environment):
        if WINDOWS:
            wscript = os.path.join(os.environ['SystemRoot'], 'System32', 'wscript.exe')
            return self.run_command([wscript, '//B', '//NoLogo', str(self.home / 'current' / 'scripts' / (launcher + '.vbs'))], expected, environment)
        if launcher == 'sync-hidden':
            return self.run_command(['/usr/bin/bash', str(self.home / 'current' / 'install.sh'), '--sync-only'], expected, environment)
        return self.run_command(['/usr/bin/bash', str(self.home / 'current' / 'scripts' / 'skillarium.sh'), 'self-update'], expected, environment)

    def app_status(self):
        """What the app before 1.0 reads."""
        self.script(self.home / 'current' / 'projects', *(['-Library'] if WINDOWS else ['--library']), self.clone, 'status')
        return json.loads([line for line in self.last_stdout.splitlines() if line.startswith('{')][-1])

    def version(self):
        return (self.home / 'current' / 'VERSION').read_text(encoding='utf-8').strip()

    def edit(self, text):
        with (self.lib.installed() / 'SKILL.md').open('a', encoding='utf-8', newline='\n') as stream:
            stream.write('\n' + text)

    def published(self):
        return self.lib.show('skills/first-skill/SKILL.md')

    # --- the scenario ---------------------------------------------------------------------------------
    def test_update_by_schedule_work_and_rollback(self):
        self.scheduled('sync-hidden')
        project = self.lib.root / 'project'
        project.mkdir()
        self.lib.git(project, 'init', '-q')
        self.script(self.home / 'current' / 'projects', 'register', project)
        self.script(self.home / 'current' / 'projects', 'bind', project, 'first-skill')
        self.script(self.home / 'current' / 'projects', 'global', 'first-skill', 'on')
        before = self.app_status()
        self.edit('Edit under 0.2.3')

        # The scheduled self-update of 0.2.3 goes to 0.9.0, whatever is the newest release. That one
        # brings Node.js and installs the new client; nothing else is needed.
        self.publish_new('1.0.0')
        self.update_to_bridge()
        self.assertEqual(self.runtimes(), [])
        self.scheduled('sync-hidden')
        self.assertIn('Edit under 0.2.3', self.published())
        self.edit('Edit under 0.9.0')
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '1.0.0')
        self.assertEqual(self.runtimes(), [f'node-v{NODE_VERSION}'])
        self.scheduled('sync-hidden')
        self.assertIn('Edit under 0.9.0', self.published())
        self.assertTrue(self.lib.installed('review-skill-updates').exists())
        self.edit('Edit under 1.0.0')
        self.scheduled('sync-hidden')
        self.assertIn('Edit under 1.0.0', self.published())
        self.assertEqual(self.node_downloads(), [0])

        # The app before 1.0 and the command keep working with the new engine and the old state.
        self.assertEqual(self.app_status(), {**before, 'libraries': self.app_status()['libraries']})
        self.assertIn('Skillarium: 1.0.0 (stable)', self.skillarium('status'))
        self.assertIn('synced', self.skillarium('libraries'))
        self.assertIn('Up to date', self.skillarium('self-update'))
        bound = project / '.agents' / 'skills' / 'first-skill'
        self.assertTrue(os.path.samefile(bound, self.clone / 'skills' / 'first-skill'))

        # Back to 0.9.0 with state the new client wrote; the bad version is skipped.
        self.script(self.home / 'current' / 'projects', 'global', 'first-skill', 'off')
        self.assertFalse(os.path.lexists(self.lib.installed()))
        self.assertIn(f'ROLLED BACK: Skillarium 1.0.0 -> {BRIDGE}', self.skillarium('rollback'))
        self.assertEqual(self.version(), BRIDGE)
        self.assertIn('Skipped after rollback: 1.0.0', self.skillarium('status'))
        self.script(self.home / 'current' / 'projects', 'global', 'first-skill', 'on')
        self.edit('Edit after the rollback')
        self.scheduled('sync-hidden')
        self.assertIn('Edit after the rollback', self.published())
        self.assertTrue(os.path.samefile(bound, self.clone / 'skills' / 'first-skill'))
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), BRIDGE)

        # A newer release brings the new client again, with the Node.js that is there already.
        self.publish_new('1.0.1')
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '1.0.1')
        self.edit('Edit under 1.0.1')
        self.scheduled('sync-hidden')
        self.assertIn('Edit under 1.0.1', self.published())
        self.assertEqual(self.node_downloads(), [0])

    def test_a_machine_that_was_off_for_long_comes_through_the_bridge(self):
        for version in ('1.0.0', '1.0.1', '1.0.2'):
            self.publish_new(version)
        self.update_to_bridge()
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '1.0.2')
        self.assertEqual(self.installed(), [old_engine.VERSION, BRIDGE, '1.0.2'])
        # Asked for by name, 0.2.3 gives the release its latest.json names, never the new engine alone.
        self.script(self.home / 'versions' / old_engine.VERSION / 'scripts' / 'skillarium', 'install',
                    '-Version' if WINDOWS else '--version', '1.0.1')
        self.assertEqual(self.version(), BRIDGE)

    def test_a_pre_release_leaves_the_stable_channel_alone(self):
        self.publish_new('1.0.0-beta.1', prerelease=True)
        self.update_to_bridge()
        self.scheduled('update-hidden')
        self.assertIn(f'Up to date: Skillarium {BRIDGE} (stable)', self.skillarium('self-update'))
        self.assertEqual(self.installed(), [old_engine.VERSION, BRIDGE])
        self.assertEqual(self.node_downloads(), [])
        # Asked for once, it stays on the stable channel too, until the release itself comes.
        self.skillarium('install', '-Version' if WINDOWS else '--version', '1.0.0-beta.1')
        self.assertIn('Up to date: Skillarium 1.0.0-beta.1 (stable)', self.skillarium('self-update'))
        self.publish_new('1.0.0-beta.2', prerelease=True)
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '1.0.0-beta.1')
        self.publish_new('1.0.0')
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '1.0.0')

    def test_the_beta_channel_goes_through_the_bridge_to_the_pre_release_and_on(self):
        self.publish_new('1.0.0-beta.1', prerelease=True)
        latest = json.loads((self.releases.folder / 'v1.0.0-beta.1' / 'latest.json').read_text(encoding='utf-8'))
        self.assertEqual(latest['version'], BRIDGE)
        # What `self-update --channel beta` of 0.2.3 leaves; the schedule goes on by it.
        (self.home / 'channel').write_text('beta\n', encoding='utf-8')
        self.update_to_bridge()
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '1.0.0-beta.1')
        self.assertIn('Skillarium: 1.0.0-beta.1 (beta)', self.skillarium('status'))
        self.edit('Edit under the pre-release')
        self.scheduled('sync-hidden')
        self.assertIn('Edit under the pre-release', self.published())
        # Rolled back, it is skipped; the next one is not.
        self.assertIn(f'ROLLED BACK: Skillarium 1.0.0-beta.1 -> {BRIDGE}', self.skillarium('rollback'))
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), BRIDGE)
        for version in ('1.0.0-beta.2', '1.0.0-beta.10', '1.0.0'):
            self.publish_new(version, prerelease='-' in version)
            self.scheduled('update-hidden')
            self.assertEqual(self.version(), version)
        self.assertEqual(self.node_downloads(), [0])

    def assert_works_on_the_bridge(self, text):
        """The hourly synchronization goes on with 0.9.0, which has stayed current."""
        self.assertEqual(self.version(), BRIDGE)
        self.edit(text)
        self.scheduled('sync-hidden')
        self.assertIn(text, self.published())

    def test_without_a_working_node_the_machine_stays_on_the_bridge(self):
        self.update_to_bridge()
        self.publish_new('1.0.0', served=None)
        for hour in range(2):
            self.scheduled('update-hidden', expected=1)
            self.assert_works_on_the_bridge(f'Hour {hour} without Node.js')
            self.assertEqual(self.runtimes(), [])
        self.assertIn(f'Skillarium 1.0.0 needs Node.js v{NODE_VERSION}, which cannot be downloaded',
                      ' '.join(self.skillarium('self-update', expected=1).split()))
        # Damaged on the way.
        self.serve_node('1.0.0', self.archive[:-1] + b'?')
        self.scheduled('update-hidden', expected=1)
        self.assertEqual(self.runtimes(), [])
        # The engine was downloaded once, and the commands of 0.9.0 go on working.
        self.assertEqual(len([path for path in self.releases.requests if 'engine-1.0.0' in path]), 1)
        self.assertEqual(self.app_status()['skills'][0]['name'], 'first-skill')
        self.assertIn('1. library', self.skillarium('libraries'))
        # One that does not start here is downloaded once.
        good = self.runtime, self.archive
        self.use_node('99.0.1', b'This is not a program.\n' * 1000)
        self.publish_new('1.0.1')
        for hour in range(2):
            self.scheduled('update-hidden', expected=1)
            self.assert_works_on_the_bridge(f'Hour {hour} with a dead Node.js')
            self.assertEqual(self.runtimes(), [f'{self.runtime}.part'])
        self.assertEqual(self.node_downloads(), [0])
        # There may be none for this system at all: that is no failure.
        self.publish_new('1.0.2', system='plan9-mips.zip')
        self.scheduled('update-hidden')
        self.assert_works_on_the_bridge('A system without Node.js')
        # Node.js works now: the machine moves on by itself, and nothing is left behind.
        self.runtime, self.archive = good
        self.publish_new('1.0.3')
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '1.0.3')
        self.assertEqual(self.runtimes(), [f'node-v{NODE_VERSION}'])
        self.edit('Edit with Node.js')
        self.scheduled('sync-hidden')
        self.assertIn('Edit with Node.js', self.published())

    def test_rollback_works_without_node(self):
        self.update_to_bridge()
        self.publish_new('1.0.0', served=None)
        self.scheduled('update-hidden', expected=1)
        self.assertIn(f'ROLLED BACK: Skillarium {BRIDGE} -> 0.2.3', self.skillarium('rollback'))
        # latest.json names no newer release, so 0.2.3 stays until a person installs one.
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '0.2.3')
        self.serve_node('1.0.0', self.archive)
        self.assertIn(f'INSTALLED: Skillarium {BRIDGE}', self.skillarium('install'))
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '1.0.0')

    def test_a_slow_download_goes_on_with_the_next_runs(self):
        self.update_to_bridge()
        # 0.9.0 and the new client continue the same file, however often they are killed.
        for version, node in (('1.0.0', NODE_VERSION), ('1.0.1', '99.1.0')):
            before = self.version()
            self.use_node(node)
            self.publish_new(version)
            part = f'{self.runtime}.part'
            sizes = [self.start_and_kill(part) for _ in range(2)]
            self.assertGreater(sizes[1], sizes[0])
            self.assertEqual(self.version(), before)
            self.assertEqual([name for name in self.runtimes() if name != f'node-v{NODE_VERSION}'], [part])
            self.scheduled('update-hidden')
            self.assertEqual(self.version(), version)
            self.assertEqual(self.node_downloads(), [0, *sizes])
        self.assertEqual(self.runtimes(), [f'node-v{NODE_VERSION}', 'node-v99.1.0'])
        # What killed installations left in versions/ goes too, but not what is being written.
        versions = self.home / 'versions'
        for name, age in (('.incoming-old', 7200), ('.incoming-new', 0)):
            (versions / name).mkdir()
            os.utime(versions / name, (time.time() - age,) * 2)
        self.publish_new('1.0.2')
        self.scheduled('update-hidden')
        self.assertEqual(self.installed(), ['.incoming-new', '1.0.0', '1.0.1', '1.0.2'])

    def start_and_kill(self, part):
        """Task Scheduler and systemd end a run that takes too long, whatever it is doing."""
        self.releases.faults['stop'] = 200_000  # then the server falls silent
        file = self.home / 'runtime' / part
        before = file.stat().st_size if file.is_file() else 0
        script = str(self.home / 'current' / 'scripts' / 'skillarium')
        command = ([POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script + '.ps1', 'self-update'] if WINDOWS
                   else ['bash', script + '.sh', 'self-update'])
        process = subprocess.Popen(command, env=self.lib.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=not WINDOWS)
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline and not (file.is_file() and file.stat().st_size >= before + 100_000):
            time.sleep(0.05)
        if WINDOWS:
            subprocess.run(['taskkill', '/T', '/F', '/PID', str(process.pid)], capture_output=True)
        else:
            os.killpg(process.pid, signal.SIGKILL)
        process.wait()
        del self.releases.faults['stop']
        return file.stat().st_size

    def test_the_new_client_brings_a_new_node_before_the_switch(self):
        self.update_to_bridge()
        self.publish_new('1.0.0')
        self.scheduled('update-hidden')
        first = [f'node-v{NODE_VERSION}']
        self.use_node('99.1.0')
        self.publish_new('1.0.1', served=None)
        self.scheduled('update-hidden', expected=1)
        self.assertEqual(self.runtimes(), first)
        self.serve_node('1.0.1', self.archive[:-1] + b'?')
        self.assertIn('Skillarium 1.0.1 needs Node.js v99.1.0, which came with a wrong checksum', self.skillarium('self-update', expected=1))
        self.assertEqual(self.runtimes(), first)
        self.use_node('99.1.1', b'This is not a program.\n' * 1000)
        self.publish_new('1.0.2')
        for _ in range(2):
            self.assertIn('which does not start on this computer', self.skillarium('self-update', expected=1))
            self.assertEqual(self.runtimes(), [*first, f'{self.runtime}.part'])
        self.assertEqual(self.node_downloads(), [0])
        self.publish_new('1.0.3', system='plan9-mips.zip')
        self.assertIn('Skillarium 1.0.3 has no Node.js for this system', self.skillarium('self-update'))
        self.assertIn('nothing installed', self.skillarium('install', expected=1))
        self.assertEqual(self.version(), '1.0.0')
        self.edit('Edit on the old Node.js')
        self.scheduled('sync-hidden')
        self.assertIn('Edit on the old Node.js', self.published())
        self.use_node('99.2.0')
        for version in ('1.0.4', '1.0.5', '1.0.6'):
            self.publish_new(version)
            self.scheduled('update-hidden')
            self.assertEqual(self.version(), version)
        # Nothing kept for a rollback needs the first Node.js any more.
        self.assertEqual(self.installed(), ['1.0.4', '1.0.5', '1.0.6'])
        self.assertEqual(self.runtimes(), ['node-v99.2.0'])
        self.scheduled('sync-hidden')
        self.assertTrue(self.lib.installed().exists())

    def damage_node(self, version):
        program = self.home / 'runtime' / f'node-v{version}' / ('node.exe' if WINDOWS else 'node')
        program.parent.mkdir(parents=True, exist_ok=True)
        program.write_bytes(b'This is not a program.\n')
        program.chmod(0o755)

    def test_a_node_that_stopped_working_is_replaced_before_a_switch(self):
        self.update_to_bridge()
        first = self.runtime, self.archive
        # Under 0.9.0, then under the new client: what lies in runtime/ is started before the switch.
        for version, node, before in (('1.0.0', NODE_VERSION, BRIDGE), ('1.0.1', '99.1.0', '1.0.0')):
            if node != NODE_VERSION:
                self.use_node(node)
            self.damage_node(node)
            self.publish_new(version, served=None)
            self.scheduled('update-hidden', expected=1)
            self.assertEqual(self.version(), before)
            self.serve_node(version, self.archive)
            self.scheduled('update-hidden')
            self.assertEqual(self.version(), version)
            self.assertIn(f'Skillarium: {version}', self.skillarium('status'))
        # The same before a rollback of the new client.
        self.damage_node(NODE_VERSION)
        served = self.releases.folder / 'v1.0.0' / first[0]
        served.unlink()
        self.assertIn('Skillarium 1.0.0 needs Node.js', self.skillarium('rollback', expected=1))
        self.assertEqual(self.version(), '1.0.1')
        self.assertFalse((self.home / 'skip').exists())
        served.write_bytes(first[1])
        self.assertIn('ROLLED BACK: Skillarium 1.0.1 -> 1.0.0', self.skillarium('rollback'))
        self.assertIn('Skillarium: 1.0.0', self.skillarium('status'))
        self.assertEqual(self.runtimes(), [f'node-v{NODE_VERSION}', 'node-v99.1.0'])

    def bootstrap(self, *args, expected=0):
        """The published script, run from memory on a machine that has nothing."""
        if WINDOWS:
            block = f"([scriptblock]::Create([IO.File]::ReadAllText('{client.ROOT / 'scripts' / 'skillarium.ps1'}')))"
            return self.run_command([POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
                                     f'& {block} {" ".join(args)}; exit $LASTEXITCODE'], expected)
        return self.run_command(['bash', '-c', 'bash -s -- "$@" < "$0"', str(client.ROOT / 'scripts' / 'skillarium.sh'), *args], expected)

    def test_a_first_installation_brings_node_itself(self):
        self.home = self.lib.root / 'new home'
        self.lib.env['SKILLARIUM_HOME'] = str(self.home)
        self.publish_new('1.0.0', served=None)
        self.assertIn('annot download', self.bootstrap('install', expected=1))
        self.assertEqual(self.runtimes(), [])
        # Left by a run that was killed.
        (self.home / 'runtime' / '.incoming' / 'node').mkdir(parents=True)
        self.serve_node('1.0.0', self.archive[:-1] + b'?')
        self.assertIn('hecksum mismatch', self.bootstrap('install', expected=1))
        self.assertEqual(self.runtimes(), [])
        self.serve_node('1.0.0', self.archive)
        self.assertIn('INSTALLED: Skillarium 1.0.0', self.bootstrap('install'))
        self.assertEqual(self.runtimes(), [f'node-v{NODE_VERSION}'])
        self.assertIn('Skillarium: 1.0.0', self.skillarium('status'))
        self.use_node('99.0.1', b'This is not a program.\n' * 1000)
        self.publish_new('1.0.1')
        self.home = self.lib.root / 'third home'
        self.lib.env['SKILLARIUM_HOME'] = str(self.home)
        self.assertIn('does not start on this computer', self.bootstrap('install', expected=1))
        self.assertEqual(self.runtimes(), [])

    def test_the_script_of_a_pre_release_installs_the_newest_release(self):
        """releases/latest has an engine that runs without Node.js as long as there are only pre-releases of the new one."""
        self.publish_new('1.0.0-beta.1', prerelease=True)
        for name, arguments, version in (('new home', (), BRIDGE), ('beta home', ('-Channel' if WINDOWS else '--channel', 'beta'), '1.0.0-beta.1')):
            self.home = self.lib.root / name
            self.lib.env['SKILLARIUM_HOME'] = str(self.home)
            self.assertIn(f'INSTALLED: Skillarium {version}', self.bootstrap('install', *arguments))
            self.assertIn(f'Skillarium: {version}', self.skillarium('status'))

    def test_app_of_the_old_release_connects_a_library_with_the_new_engine(self):
        self.publish_new('1.0.0')
        self.update_to_bridge()
        self.scheduled('update-hidden')
        output = self.script(self.home / 'current' / 'scripts' / 'setup-client', *(
            ['-Library', 'https://example.invalid/owner', '-TokenFile', 'none', '-FromApp'] if WINDOWS
            else ['--library', 'https://example.invalid/owner', '--token-file', 'none', '--from-app']), expected=1)
        self.assertIn('ERROR: Expected the library as https://host/owner/name.git', output)


if __name__ == '__main__':
    unittest.main()
