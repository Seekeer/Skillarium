"""From the real engine 0.2.3 to the TypeScript client and back.

The 0.2.3 of tests/old_engine.py updates itself from a local release. After that nothing is
called but the files schedules, the skillarium command and the app of 0.2.x know, and the
Node.js of the new engine comes from the same release, like on a user's machine.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import unittest
import zipfile

import client
from client import WINDOWS
from fake_releases import FakeReleases
from fixture import POWERSHELL, TEST_TASK, Library
import old_engine

HAS_OLD_CLIENT = bool(POWERSHELL) if WINDOWS else all(shutil.which(tool) for tool in ('bash', 'jq', 'flock', 'curl'))
NODE_VERSION = '99.0.0'


def runtime_archive(version=NODE_VERSION):
    """The Node.js of this test packed like the archives of nodejs.org; not compressed, to be quick."""
    data, name = io.BytesIO(), f'node-v{version}'
    program = Path(client.NODE).resolve().read_bytes()
    if WINDOWS:
        with zipfile.ZipFile(data, 'w', zipfile.ZIP_STORED) as archive:
            archive.writestr(f'{name}-win-x64/node.exe', program)
            archive.writestr(f'{name}-win-x64/LICENSE', 'License')
        return f'{name}-win-x64.zip', data.getvalue()
    with tarfile.open(fileobj=data, mode='w:gz', compresslevel=1) as archive:
        for path, content, mode in ((f'{name}-linux-x64/bin/node', program, 0o755), (f'{name}-linux-x64/LICENSE', b'License', 0o644)):
            info = tarfile.TarInfo(path)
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
        self.home = self.lib.root / 'engine home'
        self.lib.env.update(SKILLARIUM_HOME=str(self.home), SKILLARIUM_BIN=str(self.lib.root / 'bin'), **self.releases.env())
        for name in ('SKILLARIUM_LIBRARY', 'SKILLARIUM_NODE', 'SKILLARIUM_NO_BRIDGE'):
            self.lib.env.pop(name, None)
        self.addCleanup(self.remove_junctions)
        self.runtime, archive = runtime_archive()
        suffix = self.runtime.split(f'{NODE_VERSION}-', 1)[1]
        pins = f'node {NODE_VERSION}\n{suffix} {hashlib.sha256(archive).hexdigest()}\n'.encode()
        self.new_files = [(name, mode, pins if name == 'client/runtime.txt' else data) for name, mode, data in self.releases.files]
        self.archive = archive
        self.publish_old()
        self.old_bootstrap('install')
        self.configure()

    def remove_junctions(self):
        for name in ('current', 'current.new'):
            if WINDOWS and os.path.isjunction(self.home / name):
                os.rmdir(self.home / name)

    def publish_old(self):
        self.releases.publish(old_engine.VERSION, files=old_engine.files())

    def publish_new(self, version):
        self.releases.publish(version, files=self.new_files)
        (self.releases.folder / ('v' + version) / self.runtime).write_bytes(self.archive)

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
        where Skillarium is installed but from its own path; only 0.2.3 has to be told."""
        environment = dict(self.lib.env)
        if self.version() != old_engine.VERSION:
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
        """What the app of 0.2.x reads."""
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

        # The scheduled self-update of 0.2.3 installs the new engine; nothing else is needed.
        self.publish_new('0.9.0')
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '0.9.0')
        self.assertFalse((self.home / 'runtime').exists())
        # The next scheduled run brings Node.js once and synchronizes.
        self.scheduled('sync-hidden')
        self.assertTrue((self.home / 'runtime' / f'node-v{NODE_VERSION}').is_dir())
        self.assertIn('Edit under 0.2.3', self.published())
        self.assertTrue(self.lib.installed('review-skill-updates').exists())
        self.edit('Edit under 0.9.0')
        self.scheduled('sync-hidden')
        self.assertIn('Edit under 0.9.0', self.published())
        self.assertEqual(len([path for path in self.releases.requests if path.endswith(self.runtime)]), 1)

        # The app of 0.2.x and the command keep working with the new engine and the old state.
        self.assertEqual(self.app_status(), {**before, 'libraries': self.app_status()['libraries']})
        self.assertIn('Skillarium: 0.9.0 (stable)', self.skillarium('status'))
        self.assertIn('synced', self.skillarium('libraries'))
        self.assertIn('Up to date', self.skillarium('self-update'))
        bound = project / '.agents' / 'skills' / 'first-skill'
        self.assertTrue(os.path.samefile(bound, self.clone / 'skills' / 'first-skill'))

        # Back to 0.2.3 with state the new client wrote; the bad version is skipped.
        self.script(self.home / 'current' / 'projects', 'global', 'first-skill', 'off')
        self.assertFalse(os.path.lexists(self.lib.installed()))
        self.assertIn('ROLLED BACK: Skillarium 0.9.0 -> 0.2.3', self.skillarium('rollback'))
        self.assertEqual(self.version(), '0.2.3')
        self.assertIn('Skipped after rollback: 0.9.0', self.skillarium('status'))
        self.script(self.home / 'current' / 'projects', 'global', 'first-skill', 'on')
        self.edit('Edit after the rollback')
        self.scheduled('sync-hidden')
        self.assertIn('Edit after the rollback', self.published())
        self.assertTrue(os.path.samefile(bound, self.clone / 'skills' / 'first-skill'))
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '0.2.3')

        # A newer release brings the new client again, with the Node.js that is there already.
        self.publish_new('0.9.1')
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), '0.9.1')
        self.edit('Edit under 0.9.1')
        self.scheduled('sync-hidden')
        self.assertIn('Edit under 0.9.1', self.published())
        self.assertEqual(len([path for path in self.releases.requests if path.endswith(self.runtime)]), 1)

    def test_a_new_node_arrives_before_the_switch_and_the_old_one_leaves(self):
        self.publish_new('0.9.0')
        self.scheduled('update-hidden')
        self.scheduled('sync-hidden')
        # The next engine is pinned to another Node.js; its archive is damaged at first.
        runtimes = self.home / 'runtime'
        old_name, name = self.runtime, self.runtime.replace(NODE_VERSION, '99.1.0')
        archive = runtime_archive('99.1.0')[1]
        pins = next(data for path, _, data in self.new_files if path == 'client/runtime.txt').decode()
        pins = pins.replace(NODE_VERSION, '99.1.0').replace(hashlib.sha256(self.archive).hexdigest(), hashlib.sha256(archive).hexdigest())
        files = [(path, mode, pins.encode() if path == 'client/runtime.txt' else data) for path, mode, data in self.new_files]
        for version in ('0.9.1', '0.9.2', '0.9.3'):
            self.releases.publish(version, files=files)
            folder = self.releases.folder / ('v' + version)
            if version == '0.9.1':
                (folder / name).write_bytes(archive[:-1] + b'?')
                self.scheduled('update-hidden', expected=1)
                self.assertEqual(self.version(), '0.9.0')
                self.assertEqual([item.name for item in runtimes.iterdir()], [f'node-v{NODE_VERSION}'])
            (folder / name).write_bytes(archive)
            self.scheduled('update-hidden')
            self.assertEqual(self.version(), version)
            self.assertTrue((runtimes / 'node-v99.1.0').is_dir())
        # Nothing kept for a rollback needs the first Node.js any more.
        self.assertEqual(sorted(item.name for item in (self.home / 'versions').iterdir()), ['0.9.1', '0.9.2', '0.9.3'])
        self.assertEqual([item.name for item in runtimes.iterdir()], ['node-v99.1.0'], old_name)
        self.scheduled('sync-hidden')
        self.assertTrue(self.lib.installed().exists())

    def test_app_of_the_old_release_connects_a_library_with_the_new_engine(self):
        self.publish_new('0.9.0')
        self.scheduled('update-hidden')
        output = self.script(self.home / 'current' / 'scripts' / 'setup-client', *(
            ['-Library', 'https://example.invalid/owner', '-TokenFile', 'none', '-FromApp'] if WINDOWS
            else ['--library', 'https://example.invalid/owner', '--token-file', 'none', '--from-app']), expected=1)
        self.assertIn('ERROR: Expected the library as https://host/owner/name.git', output)

    def test_a_broken_runtime_changes_nothing_and_the_next_run_repairs_it(self):
        self.publish_new('0.9.0')
        archive = self.releases.folder / 'v0.9.0' / self.runtime
        archive.write_bytes(self.archive[:-1] + b'?')
        self.scheduled('update-hidden')
        self.scheduled('sync-hidden', expected=1)
        self.assertEqual([item.name for item in (self.home / 'runtime').iterdir()], [])
        archive.write_bytes(self.archive)
        self.scheduled('sync-hidden')
        self.assertTrue(self.lib.installed().exists())


if __name__ == '__main__':
    unittest.main()
