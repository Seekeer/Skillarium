"""Engine installation from releases: versions/<v> + current, self-update,
checksum and download failures, rollback, channels and library format, and the
Node.js that later engines need before one of them becomes current.

Releases come from tests/fake_releases.py; every machine path is a temporary
HOME, so the real profile and PATH are never touched.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import zipfile

from fake_releases import FakeReleases
from fixture import HAS_BASH_CLIENT, POWERSHELL, ROOT, TEST_TASK

WINDOWS = os.name == 'nt'
NODE = '99.0.0'
NODE_ARCHIVE = f'node-v{NODE}-win-x64.zip' if WINDOWS else f'node-v{NODE}-linux-x64.tar.gz'


def node_program(folder, answer='v' + NODE):
    """A stand-in for Node.js: a program that answers any question with its version."""
    if not WINDOWS:
        return f'#!/bin/sh\necho {answer}\n'.encode()
    program = Path(folder) / f'node {answer}.exe'
    source = f'public class Program {{ public static void Main() {{ System.Console.WriteLine("{answer}"); }} }}'
    subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command',
                    f"Add-Type -TypeDefinition '{source}' -OutputAssembly '{program}' -OutputType ConsoleApplication"],
                   check=True, capture_output=True)
    return program.read_bytes()


def node_archive(program):
    """Packed like the archives of nodejs.org, with half a megabyte of ballast to interrupt."""
    data, name = io.BytesIO(), f'node-v{NODE}'
    ballast = os.urandom(500_000)
    if WINDOWS:
        with zipfile.ZipFile(data, 'w') as archive:
            for path, content in (('node.exe', program), ('LICENSE', ballast)):
                archive.writestr(f'{name}-win-x64/{path}', content)
        return data.getvalue()
    with tarfile.open(fileobj=data, mode='w:gz') as archive:
        for path, content, mode in (('bin/node', program, 0o755), ('LICENSE', ballast, 0o644)):
            info = tarfile.TarInfo(f'{name}-linux-x64/{path}')
            info.size, info.mode = len(content), mode
            archive.addfile(info, io.BytesIO(content))
    return data.getvalue()


class EngineInstall:
    """Shared scenarios; subclasses run them through one platform's skillarium."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='skillarium install ')
        self.root = Path(self.temporary.name)
        self.releases = FakeReleases(self.root / 'releases')
        self.home = self.root / 'engine home'
        self.addCleanup(self.temporary.cleanup)
        self.addCleanup(self.releases.stop)

    def run_skillarium(self, *args, expected=0, env=None):
        raise NotImplementedError

    def version(self):
        return (self.home / 'current' / 'VERSION').read_text(encoding='utf-8').strip()

    def installed(self):
        return sorted(item.name for item in (self.home / 'versions').iterdir() if not item.name.startswith('.'))

    def configure_library(self, format_):
        library = self.root / 'library'
        library.mkdir(exist_ok=True)
        (library / 'agent-skills.json').write_text(json.dumps({'version': 1, 'format': format_}), encoding='utf-8')
        (library / 'sources.json').write_text('{"version": 2, "skills": {}}', encoding='utf-8')
        return {'SKILLARIUM_LIBRARY': str(library)}

    def test_install_update_and_status(self):
        self.releases.publish('0.1.0')
        output = self.run_skillarium('install')
        self.assertIn('INSTALLED: Skillarium 0.1.0', output)
        self.assertEqual(self.version(), '0.1.0')
        self.assertTrue((self.home / 'current' / 'scripts' / 'client.ps1').is_file())
        self.assertTrue(self.command.is_file())
        self.assertIn('Up to date: Skillarium 0.1.0', self.run_skillarium('self-update'))
        self.releases.publish('0.2.0')
        self.assertIn('UPDATED: Skillarium 0.1.0 -> 0.2.0', self.run_skillarium('self-update'))
        self.assertEqual(self.version(), '0.2.0')
        self.assertEqual(self.installed(), ['0.1.0', '0.2.0'])
        status = self.run_skillarium('status', env=self.configure_library(1))
        self.assertIn('Skillarium: 0.2.0 (stable)', status)
        self.assertIn('format 1, engine supports 1; mode: normal', status)

    def test_update_commands_run_the_installed_engine(self):
        self.releases.publish('0.1.0')
        self.assertIn('not installed', self.run_skillarium('updates', expected=1))
        self.run_skillarium('install')
        library, remote = self.root / 'library', self.root / 'library.git'
        subprocess.run(['git', 'init', '-q', '--bare', str(remote)], check=True)
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(library)], check=True)
        shutil.copy2(ROOT / 'templates' / 'library' / 'agent-skills.json', library / 'agent-skills.json')
        (library / 'sources.json').write_text('{"version": 2, "skills": {}}\n', encoding='utf-8')
        for command in (['add', '-A'], ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-q', '-m', 'Library'],
                        ['remote', 'add', 'origin', str(remote)], ['push', '-q', 'origin', 'main']):
            subprocess.run(['git', '-C', str(library), *command], check=True)
        env = {'SKILLARIUM_LIBRARY': str(library)}
        self.assertIn('No pending external updates', self.run_skillarium('updates', env=env))
        self.assertIn('no-such-skill', self.run_skillarium('review', 'no-such-skill', env=env, expected=1))
        wrong = self.run_skillarium('approve', 'only-a-name', env=env, expected=None)
        self.assertIn('approve', wrong.lower())
        self.assertNotIn('only-a-name', wrong)

    def test_broken_checksum_and_interrupted_download_change_nothing(self):
        self.releases.publish('0.1.0')
        self.run_skillarium('install')
        self.releases.publish('0.2.0', corrupt=True)
        output = self.run_skillarium('self-update', expected=1)
        self.assertIn('checksum mismatch', output.lower())
        self.assertEqual(self.version(), '0.1.0')
        self.releases.publish('0.2.1')
        self.releases.faults['truncate'] = 1
        self.run_skillarium('self-update', expected=1)
        self.assertEqual(self.version(), '0.1.0')
        self.assertEqual(self.installed(), ['0.1.0'])
        self.assertIn('UPDATED: Skillarium 0.1.0 -> 0.2.1', self.run_skillarium('self-update'))

    def test_rollback_skips_the_bad_version_and_old_versions_are_pruned(self):
        for version in ('0.1.0', '0.2.0'):
            self.releases.publish(version)
            self.run_skillarium('install' if version == '0.1.0' else 'self-update')
        self.assertIn('ROLLED BACK: Skillarium 0.2.0 -> 0.1.0', self.run_skillarium('rollback'))
        self.assertEqual(self.version(), '0.1.0')
        self.assertIn('rolled back', self.run_skillarium('self-update').lower())
        self.assertEqual(self.version(), '0.1.0')
        for version in ('0.3.0', '0.4.0', '0.5.0'):
            self.releases.publish(version)
            self.run_skillarium('self-update')
        self.assertEqual(self.version(), '0.5.0')
        # The current version and the two most recently active ones stay.
        self.assertEqual(self.installed(), ['0.3.0', '0.4.0', '0.5.0'])

    def test_beta_channel_takes_pre_releases(self):
        self.releases.publish('0.1.0')
        self.run_skillarium('install')
        self.releases.publish('0.2.0-beta.1', prerelease=True)
        self.assertIn('Up to date', self.run_skillarium('self-update'))
        self.assertIn('UPDATED: Skillarium 0.1.0 -> 0.2.0-beta.1', self.run_skillarium('self-update', '--channel', 'beta'))
        self.assertIn('(beta)', self.run_skillarium('status'))
        self.releases.publish('0.2.0')
        # 0.2.0 is newer than its own pre-release.
        self.assertIn('UPDATED: Skillarium 0.2.0-beta.1 -> 0.2.0', self.run_skillarium('self-update'))

    def test_release_that_cannot_read_the_library_is_skipped(self):
        self.releases.publish('0.1.0')
        env = self.configure_library(2)
        output = self.run_skillarium('install', expected=1, env=env)
        self.assertIn('supports library format up to 1; the library has 2', output)
        self.assertFalse((self.home / 'current').exists())
        status = self.run_skillarium('install')
        self.assertIn('INSTALLED', status)
        self.assertIn('mode: read-only', self.run_skillarium('status', env=env))

    # --- Engines that need Node.js: this version brings it before it hands over ------------------
    def publish_with_node(self, version, archive, served=None, pins=None):
        """An engine pinned to the Node.js in archive; served: what the release really has."""
        pins = pins or f'node {NODE}\n{NODE_ARCHIVE.split("-", 2)[2]} {hashlib.sha256(archive).hexdigest()}\n'
        files = [*self.releases.files, ('client/runtime.txt', 0o644, pins.encode())]
        self.releases.publish(version, files=files, frozen='0.9.0')
        if served != b'':
            self.serve_node(version, served or archive)

    def serve_node(self, version, archive):
        (self.releases.folder / ('v' + version) / NODE_ARCHIVE).write_bytes(archive)

    def runtimes(self):
        folder = self.home / 'runtime'
        return sorted(item.name for item in folder.iterdir()) if folder.is_dir() else []

    def install_this_version(self):
        self.releases.publish('0.9.0')
        self.run_skillarium('install')

    def test_node_arrives_before_the_engine_that_needs_it(self):
        self.install_this_version()
        archive = node_archive(node_program(self.root))
        self.publish_with_node('1.0.0', archive)
        self.assertIn('UPDATED: Skillarium 0.9.0 -> 1.0.0', self.run_skillarium('self-update'))
        self.assertEqual(self.version(), '1.0.0')
        self.assertEqual(self.runtimes(), [f'node-v{NODE}'])
        self.assertEqual(sorted(item.name for item in (self.home / 'runtime' / f'node-v{NODE}').iterdir()),
                         ['LICENSE', 'node.exe' if WINDOWS else 'node'])
        # The version keeps the feed that describes it, not the one for the clients before 0.9.0.
        release = json.loads((self.home / 'current' / 'release.json').read_text(encoding='utf-8'))
        self.assertEqual(release['version'], '1.0.0')
        # Back here and forward again: the bad release is skipped, a newer one finds its Node.js.
        self.assertIn('ROLLED BACK: Skillarium 1.0.0 -> 0.9.0', self.run_skillarium('rollback'))
        self.assertIn('rolled back', self.run_skillarium('self-update'))
        self.assertEqual(self.version(), '0.9.0')
        self.publish_with_node('1.0.1', archive)
        self.assertIn('UPDATED: Skillarium 0.9.0 -> 1.0.1', self.run_skillarium('self-update'))
        self.assertEqual(self.releases.ranges, [(NODE_ARCHIVE, 0)])

    def test_releases_are_chosen_by_their_own_feed(self):
        self.install_this_version()
        self.publish_with_node('1.0.0', node_archive(node_program(self.root)))
        # A release before 0.9.0 has latest.json alone, and it can still be asked for.
        self.releases.publish('0.2.3')
        (self.releases.folder / 'v0.2.3' / 'feed.json').unlink()
        self.assertIn('INSTALLED: Skillarium 0.2.3', self.run_skillarium('install', '--version', '0.2.3'))
        self.assertIn('INSTALLED: Skillarium 1.0.0', self.run_skillarium('install', '--version', '1.0.0'))
        # Never another version than the one asked for.
        (self.releases.folder / 'v1.0.0' / 'feed.json').unlink()
        self.assertIn('invalid release feed', self.run_skillarium('install', '--version', '1.0.0', expected=1).lower())
        self.assertEqual(self.version(), '1.0.0')

    def assert_stays(self, reason, expected=1):
        output = self.run_skillarium('self-update', expected=expected)
        self.assertIn(reason, ' '.join(output.split()))
        self.assertEqual(self.version(), '0.9.0')
        self.assertIn('Skillarium: 0.9.0 (stable)', self.run_skillarium('status'))

    def test_without_a_working_node_this_version_stays(self):
        self.releases.publish('0.2.3')
        self.run_skillarium('install')
        self.releases.publish('0.9.0')
        self.run_skillarium('self-update')
        archive = node_archive(node_program(self.root))
        self.publish_with_node('1.0.0', archive, served=b'')
        for _ in range(2):
            self.assert_stays('cannot be downloaded')
            self.assertEqual(self.runtimes(), [])
        # Damaged on the way: nothing useless is kept.
        self.serve_node('1.0.0', archive[:-1] + b'?')
        self.assert_stays('came with a wrong checksum')
        self.assertEqual(self.runtimes(), [])
        # The engine itself was downloaded once and waits.
        self.assertEqual(len([path for path in self.releases.requests if 'engine-1.0.0' in path]), 1)
        self.assertEqual(self.installed(), ['0.2.3', '0.9.0', '1.0.0'])
        # The release that could not start is no obstacle for a rollback.
        self.assertIn('ROLLED BACK: Skillarium 0.9.0 -> 0.2.3', self.run_skillarium('rollback'))
        self.assertIn('INSTALLED: Skillarium 0.9.0', self.run_skillarium('install', '--version', '0.9.0'))
        self.serve_node('1.0.0', archive)
        self.assertIn('UPDATED: Skillarium 0.9.0 -> 1.0.0', self.run_skillarium('self-update'))
        self.assertEqual(self.runtimes(), [f'node-v{NODE}'])

    def test_a_node_that_does_not_start_is_kept_packed_and_tried_again(self):
        self.install_this_version()
        broken = node_archive(b'This is not a program.\n' * 100)
        self.publish_with_node('1.0.0', broken)
        for _ in range(2):
            self.assert_stays('does not start on this computer')
            self.assertEqual(self.runtimes(), [NODE_ARCHIVE + '.part'])
        self.assertEqual(self.releases.ranges, [(NODE_ARCHIVE, 0)])
        # A program that starts but is something else does not count either.
        self.publish_with_node('1.0.1', node_archive(node_program(self.root, 'v1.0.0')))
        # What was kept is not what this release is pinned to: it goes, and the next run starts over.
        self.assert_stays('came with a wrong checksum')
        self.assert_stays('does not start on this computer (v1.0.0)')
        self.publish_with_node('1.0.2', node_archive(node_program(self.root)))
        self.assert_stays('came with a wrong checksum')
        self.assertIn('UPDATED: Skillarium 0.9.0 -> 1.0.2', self.run_skillarium('self-update'))
        self.assertEqual(self.runtimes(), [f'node-v{NODE}'])

    def test_a_node_that_stopped_working_is_replaced_before_the_switch(self):
        self.install_this_version()
        good = node_program(self.root)
        archive = node_archive(good)
        program = self.home / 'runtime' / f'node-v{NODE}' / ('node.exe' if WINDOWS else 'node')
        program.parent.mkdir(parents=True)
        # Damaged, or another program under this name: neither lets current switch.
        for content in (b'This is not a program.\n', node_program(self.root, 'v1.0.0')):
            program.write_bytes(content)
            program.chmod(0o755)
            self.publish_with_node('1.0.0', archive, served=b'')
            self.assert_stays('cannot be downloaded')
        self.serve_node('1.0.0', archive)
        self.assertIn('UPDATED: Skillarium 0.9.0 -> 1.0.0', self.run_skillarium('self-update'))
        self.assertEqual(program.read_bytes(), good)
        self.assertEqual(self.runtimes(), [f'node-v{NODE}'])
        # The same before a rollback to a version that needs it.
        self.run_skillarium('install', '--version', '0.9.0')
        program.write_bytes(b'This is not a program.\n')
        (self.releases.folder / 'v1.0.0' / NODE_ARCHIVE).unlink()
        self.assertIn('cannot be downloaded', self.run_skillarium('rollback', expected=1))
        self.assertEqual(self.version(), '0.9.0')
        self.assertFalse((self.home / 'skip').exists())
        self.serve_node('1.0.0', archive)
        self.assertIn('ROLLED BACK: Skillarium 0.9.0 -> 1.0.0', self.run_skillarium('rollback'))
        self.assertEqual(program.read_bytes(), good)

    def test_a_system_without_node_skips_the_release(self):
        self.install_this_version()
        self.publish_with_node('1.0.0', b'', served=b'', pins=f'node {NODE}\nlinux-riscv64.tar.gz {"0" * 64}\n')
        self.assert_stays('Skillarium 1.0.0 has no Node.js for this', expected=0)
        self.assertIn('nothing installed', self.run_skillarium('install', '--version', '1.0.0', expected=1))
        self.assertEqual(self.version(), '0.9.0')
        self.assertEqual(self.runtimes(), [])

    def test_a_killed_download_goes_on_with_the_next_run(self):
        self.install_this_version()
        archive = node_archive(node_program(self.root))
        self.publish_with_node('1.0.0', archive)
        part = self.home / 'runtime' / (NODE_ARCHIVE + '.part')
        self.releases.faults['stop'] = 200_000
        sizes = []
        for _ in range(2):
            # Task Scheduler and systemd end a run that takes too long, whatever it is doing.
            process = subprocess.Popen(self.command_line('self-update'), env=self.environment(), stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, start_new_session=not WINDOWS)
            deadline = time.monotonic() + 60
            before = sizes[-1] if sizes else 0
            while time.monotonic() < deadline and not (part.is_file() and part.stat().st_size >= before + 100_000):
                time.sleep(0.05)
            if WINDOWS:
                subprocess.run(['taskkill', '/T', '/F', '/PID', str(process.pid)], capture_output=True)
            else:
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            self.assertEqual(self.version(), '0.9.0')
            self.assertEqual(self.runtimes(), [part.name])
            sizes.append(part.stat().st_size)
        self.assertGreater(sizes[1], sizes[0])
        del self.releases.faults['stop']
        self.assertIn('UPDATED: Skillarium 0.9.0 -> 1.0.0', self.run_skillarium('self-update'))
        self.assertEqual(self.releases.ranges, [(NODE_ARCHIVE, first) for first in (0, *sizes)])
        self.assertEqual(self.runtimes(), [f'node-v{NODE}'])


@unittest.skipUnless(WINDOWS and POWERSHELL, 'Windows PowerShell unavailable')
class PowerShellEngineInstallTests(EngineInstall, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.command = self.home / 'bin' / 'skillarium.cmd'

    def environment(self, env=None):
        environment = dict(os.environ, SKILLARIUM_HOME=str(self.home), APPDATA=str(self.root / 'appdata'),
                           SKILLARIUM_TASK_NAME=TEST_TASK, SKILLARIUM_UPDATE_TASK=TEST_TASK + '-Update',
                           **self.releases.env(), **(env or {}))
        if not env:
            environment.pop('SKILLARIUM_LIBRARY', None)
        return environment

    def command_line(self, *args, script=None):
        arguments = [{'--channel': '-Channel', '--version': '-Version'}.get(item, item) for item in args]
        return [POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                '-File', str(script or ROOT / 'scripts' / 'skillarium.ps1'), *arguments]

    def run_skillarium(self, *args, expected=0, env=None, script=None):
        result = subprocess.run(self.command_line(*args, script=script), env=self.environment(env),
                                capture_output=True, text=True, encoding='utf-8', errors='replace')
        output = result.stdout + result.stderr
        if expected is not None:
            self.assertEqual(result.returncode, expected, output)
        return output

    def run_installed(self, *args):
        """The installed engine, as its scheduled task runs it (current\\scripts\\skillarium.ps1)."""
        return self.run_skillarium(*args, script=self.home / 'current' / 'scripts' / 'skillarium.ps1')

    def scheduled_task(self, task):
        """Action and first trigger start of a task; empty when there is none."""
        script = (f"$t = Get-ScheduledTask -TaskName '{task}' -ErrorAction SilentlyContinue; "
                  "if ($t) { $t.Actions[0].Execute + '|' + $t.Actions[0].Arguments + '|' + $t.Triggers[0].StartBoundary }")
        return subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', script],
                              capture_output=True, text=True).stdout.strip()

    def assert_task(self, task, hidden, start):
        execute, arguments, boundary = self.scheduled_task(task).split('|', 2)
        if hidden:
            self.assertTrue(execute.lower().endswith('\\system32\\wscript.exe'), execute)
            self.assertIn(str(self.home / 'current' / 'scripts' / 'update-hidden.vbs'), arguments)
        else:
            self.assertTrue(execute.lower().endswith('\\powershell.exe'), execute)
            self.assertIn(str(self.home / 'current' / 'scripts' / 'skillarium.ps1'), arguments)
        # The schedule is kept whatever the action becomes.
        self.assertEqual(boundary, start)

    def test_self_update_task_moves_to_the_hidden_launcher_from_a_real_older_engine(self):
        task = TEST_TASK + '-Update'
        remove = f"Unregister-ScheduledTask -TaskName '{task}' -Confirm:$false -ErrorAction SilentlyContinue"
        self.addCleanup(subprocess.run, [POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', remove], capture_output=True)
        # 0.1.0 is Skillarium 0.1.4 as released: powershell.exe -WindowStyle Hidden runs the task (it
        # flashes a console), there is no launcher and nothing moves the task.
        old_script = (ROOT / 'tests' / 'fixtures' / 'skillarium-0.1.4.ps1').read_bytes().replace(b'\r\n', b'\n')
        files = self.releases.files
        self.releases.files = [(name, mode, old_script if name == 'scripts/skillarium.ps1' else data)
                               for name, mode, data in files if name != 'scripts/update-hidden.vbs']
        self.releases.publish('0.1.0')
        self.releases.files = files
        self.run_skillarium('install')
        self.run_installed('enable-updates')
        start = self.scheduled_task(task).split('|', 2)[2]
        self.assert_task(task, hidden=False, start=start)
        # The old engine installs the new one but keeps running its own code: the task moves on
        # the next run, which is the new engine's.
        self.releases.publish('0.1.1')
        output = self.run_installed('self-update')
        self.assertIn('UPDATED: Skillarium 0.1.0 -> 0.1.1', output)
        self.assertNotIn('now runs hidden', output)
        self.assert_task(task, hidden=False, start=start)
        self.assertIn('now runs hidden', self.run_installed('self-update'))
        self.assert_task(task, hidden=True, start=start)
        self.assertNotIn('now runs hidden', self.run_installed('self-update'))
        # Rolling back to the engine without the launcher keeps the task able to run.
        self.assertIn('runs PowerShell directly', self.run_installed('rollback'))
        self.assertEqual(self.version(), '0.1.0')
        self.assert_task(task, hidden=False, start=start)
        # Back on a newer release, the same two-step move happens again.
        self.releases.publish('0.1.2')
        self.assertIn('UPDATED: Skillarium 0.1.0 -> 0.1.2', self.run_installed('self-update'))
        self.assert_task(task, hidden=False, start=start)
        self.assertIn('now runs hidden', self.run_installed('self-update'))
        self.assert_task(task, hidden=True, start=start)
        # A new registration runs hidden from the start.
        self.run_installed('disable-updates')
        self.assertEqual(self.scheduled_task(task), '')
        self.run_installed('enable-updates')
        self.assertIn('wscript.exe|//B //NoLogo', self.scheduled_task(task))
        # The launcher itself runs the installed engine's self-update with its exit code.
        launcher = self.home / 'current' / 'scripts' / 'update-hidden.vbs'
        environment = dict(os.environ, SKILLARIUM_HOME=str(self.home), APPDATA=str(self.root / 'appdata'),
                           SKILLARIUM_UPDATE_TASK=task, **self.releases.env())
        wscript = os.path.join(os.environ['SystemRoot'], 'System32', 'wscript.exe')
        self.releases.publish('0.2.0')
        result = subprocess.run([wscript, '//B', '//NoLogo', str(launcher)], env=environment, timeout=180)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.version(), '0.2.0')
        # A failing run reaches Task Scheduler as a failure.
        self.releases.publish('0.3.0', corrupt=True)
        failed = subprocess.run([wscript, '//B', '//NoLogo', str(launcher)], env=environment, timeout=180)
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(self.version(), '0.2.0')

    def test_add_runs_the_first_working_python(self):
        """Candidates are judged by running them: WindowsApps holds the Store stubs, which only
        print an advice, and also the real launcher of the Python install manager."""
        self.releases.publish('0.1.0')
        self.run_skillarium('install')
        library = self.root / 'library'
        env = self.configure_library(1)
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(library)], check=True)
        skill = self.root / 'my skill' / 'new-skill'
        skill.mkdir(parents=True)
        (skill / 'SKILL.md').write_text('---\nname: new-skill\ndescription: Test\n---\nText\n', newline='\n')
        tools = [os.path.dirname(shutil.which('git')), os.path.join(os.environ['SystemRoot'], 'System32')]
        real = f'@"{sys.executable}" %*\r\n'
        launcher = f'@"{sys.executable}" %2 %3 %4 %5 %6\r\n'  # py -3 <arguments>
        stub = '@echo Python was not found; run without arguments to install from the Microsoft Store 1>&2\r\n@exit /b 9009\r\n'
        old = '@if "%1"=="--version" (echo Python 3.8.10) else (echo OLD PYTHON RAN)\r\n'

        def add(*folders, expected=0):
            """folders: (name, {command: script}) in the order of PATH."""
            path = []
            for number, (name, commands) in enumerate(folders):
                folder = self.root / f'{number}-{len(folders)}-{expected}-{"-".join(commands)}' / name
                folder.mkdir(parents=True, exist_ok=True)
                for command, text in commands.items():
                    (folder / (command + '.cmd')).write_text(text, newline='')
                path.append(str(folder))
            return self.run_skillarium('add', str(skill), '--dry-run', expected=expected,
                                       env={**env, 'PATH': os.pathsep.join([*path, *tools])})

        apps, programs = 'Microsoft/WindowsApps', 'Programs/Python'
        self.assertIn('Проверка пройдена: new-skill', add((apps, {'py': launcher})))
        self.assertIn('new-skill', add((apps, {'python': stub, 'python3': stub}), (programs, {'python': real})))
        output = add((programs, {'py': old}), (apps, {'python3': real}))
        self.assertIn('new-skill', output)
        self.assertNotIn('OLD PYTHON RAN', output)
        # An alias left by a removed package cannot even be started: the next candidate is tried.
        broken = self.root / 'broken' / 'WindowsApps'
        broken.mkdir(parents=True)
        (broken / 'python.exe').write_bytes(b'')
        tools.insert(0, str(broken))
        self.assertIn('needs Python 3.9', add(expected=1))
        self.assertIn('new-skill', add((programs, {'python3': real})))
        for useless in ({'python': stub, 'python3': stub}, {'python': old}, {}):
            self.assertIn('needs Python 3.9', add((apps, useless), expected=1))

    def test_looking_for_python_does_not_let_the_install_manager_download_one(self):
        self.releases.publish('0.1.0')
        self.run_skillarium('install')
        folder = self.root / 'WindowsApps'
        folder.mkdir()
        log = self.root / 'seen.txt'
        (folder / 'py.cmd').write_text(f'@echo %PYTHON_MANAGER_AUTOMATIC_INSTALL%>>"{log}"\r\n@exit /b 1\r\n', newline='')
        path = os.pathsep.join([str(folder), os.path.join(os.environ['SystemRoot'], 'System32')])
        self.run_skillarium('add', str(self.root), expected=1, env={**self.configure_library(1), 'PATH': path})
        self.assertEqual(log.read_text().split(), ['false'])

    def test_bootstrap_scriptblock_passes_role_arguments(self):
        self.releases.publish('0.1.0')
        # The published bootstrap runs from memory, as irm | scriptblock does; neither success nor
        # failure may close the user's PowerShell window.
        block = f"([scriptblock]::Create([IO.File]::ReadAllText('{ROOT / 'scripts' / 'skillarium.ps1'}')))"
        script = (f"& {block} install; \"after install $LASTEXITCODE\"; "
                  f"& {block} rollback; \"after failure $LASTEXITCODE\"")
        environment = dict(os.environ, SKILLARIUM_HOME=str(self.home), APPDATA=str(self.root / 'appdata'),
                           **self.releases.env())
        result = subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                                 '-Command', script], env=environment, capture_output=True, text=True,
                                encoding='utf-8', errors='replace')
        self.assertIn('after install 0', result.stdout, result.stdout + result.stderr)
        self.assertIn('after failure 1', result.stdout, result.stdout + result.stderr)
        self.assertEqual(self.version(), '0.1.0')


@unittest.skipUnless(HAS_BASH_CLIENT, 'Linux client tools unavailable')
class BashEngineInstallTests(EngineInstall, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.command = self.root / 'bin' / 'skillarium'

    def environment(self, env=None):
        environment = dict(os.environ, SKILLARIUM_HOME=str(self.home), SKILLARIUM_BIN=str(self.root / 'bin'),
                           XDG_CONFIG_HOME=str(self.root / 'config'), **self.releases.env(), **(env or {}))
        if not env:
            environment.pop('SKILLARIUM_LIBRARY', None)
        return environment

    def command_line(self, *args):
        return ['bash', str(ROOT / 'scripts' / 'skillarium.sh'), *args]

    def run_skillarium(self, *args, expected=0, env=None):
        result = subprocess.run(self.command_line(*args), env=self.environment(env),
                                capture_output=True, text=True, encoding='utf-8')
        output = result.stdout + result.stderr
        if expected is not None:
            self.assertEqual(result.returncode, expected, output)
        return output

    def test_bootstrap_from_a_pipe(self):
        self.releases.publish('0.1.0')
        script = (ROOT / 'scripts' / 'skillarium.sh').read_bytes()
        environment = dict(os.environ, SKILLARIUM_HOME=str(self.home), SKILLARIUM_BIN=str(self.root / 'bin'),
                           **self.releases.env())
        result = subprocess.run(['bash', '-s', '--', 'install'], input=script, env=environment, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr.decode(errors='replace'))
        self.assertTrue((self.home / 'current').is_symlink())
        installed = subprocess.run([str(self.command), 'status'], env=environment, capture_output=True, text=True)
        self.assertIn('Skillarium: 0.1.0', installed.stdout)


if __name__ == '__main__':
    unittest.main()
