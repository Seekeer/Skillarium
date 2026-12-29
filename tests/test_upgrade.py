"""From the engines 0.2.3 and 0.9.0 to the client in Rust and back.

The engines of tests/old_engine.py update themselves from local releases. After that nothing
is called but the files schedules, the skillarium command and the app before 0.9.1 know, like on
a user's machine.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
import unittest

import client
from client import WINDOWS
from fake_releases import FakeReleases
from fixture import POWERSHELL, TEST_TASK, Library
import old_engine

HAS_OLD_CLIENT = bool(POWERSHELL) if WINDOWS else all(shutil.which(tool) for tool in ('bash', 'jq', 'flock', 'curl'))
BRIDGE = old_engine.BRIDGE
DEAD = b'This is not a program.\n' * 1000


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
        for name in ('SKILLARIUM_LIBRARY', 'SKILLARIUM_NO_BRIDGE'):
            self.lib.env.pop(name, None)
        self.addCleanup(self.remove_junctions)
        self.releases.publish(old_engine.VERSION, files=old_engine.files())
        self.old_bootstrap('install')
        self.configure()
        self.releases.publish(BRIDGE, files=old_engine.files(BRIDGE))

    def remove_junctions(self):
        for name in ('current', 'current.new'):
            if WINDOWS and os.path.isjunction(self.home / name):
                os.rmdir(self.home / name)

    def publish_new(self, version, program=None, **options):
        """The client in Rust. program: other bytes in its place; b'' for a release that has none for this system."""
        files = [(path, mode, data if path != client.PROGRAM or program is None else program) for path, mode, data in self.releases.files]
        self.releases.publish(version, files=[item for item in files if item[2]], **options)

    def downloads(self, version):
        return len([path for path in self.releases.requests if f'skillarium-engine-{version}.' in path])

    def installed(self):
        return sorted(item.name for item in (self.home / 'versions').iterdir())

    def update(self, version):
        self.scheduled('update-hidden')
        self.assertEqual(self.version(), version)

    def check_sync(self, text):
        """The hourly synchronization publishes an edit, whatever engine is current."""
        self.edit(text)
        self.scheduled('sync-hidden')
        self.assertIn(text, self.published())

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
            line = subprocess.list2cmdline([str(self.home / 'bin' / 'skillarium.cmd'), *args])
            return self.run_command(f'cmd /d /s /c "{line}"', expected)
        return self.run_command([str(self.lib.root / 'bin' / 'skillarium'), *args], expected)

    def scheduled(self, launcher, expected=0):
        """The action of the hourly task or timer: sync-hidden or update-hidden. It does not know
        where Skillarium is installed but from its own path; only a client before 0.9.1 has to be told."""
        environment = dict(self.lib.env)
        if (self.home / 'current' / client.PROGRAM).is_file():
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
        """What the app before 0.9.1 reads."""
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

        self.update(BRIDGE)
        self.scheduled('sync-hidden')
        self.assertIn('Edit under 0.2.3', self.published())
        self.edit('Edit under 0.9.0')
        self.publish_new('1.0.0')
        self.update('1.0.0')
        self.scheduled('sync-hidden')
        self.assertIn('Edit under 0.9.0', self.published())
        self.assertTrue(self.lib.installed('review-skill-updates').exists())
        self.check_sync('Edit under 1.0.0')

        # The app before 0.9.1 and the command keep working with the new engine and the old state.
        # It ignores what the new engine tells about a skill in addition.
        after = self.app_status()
        for skill in after['skills']:
            self.assertEqual(skill.pop('description'), 'Test skill')
            self.assertTrue(skill.pop('added') and skill.pop('changed'))
        self.assertEqual(after, {**before, 'libraries': after['libraries']})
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
        self.check_sync('Edit after the rollback')
        self.assertTrue(os.path.samefile(bound, self.clone / 'skills' / 'first-skill'))
        self.update(BRIDGE)

        # A newer release brings the new client again.
        self.publish_new('1.0.1')
        self.update('1.0.1')
        self.check_sync('Edit under 1.0.1')

    def test_a_machine_that_was_off_for_long_comes_at_once(self):
        self.scheduled('sync-hidden')
        for version in ('1.0.0', '1.0.1', '1.0.2'):
            self.publish_new(version)
        self.update('1.0.2')
        self.assertEqual(self.installed(), [old_engine.VERSION, '1.0.2'])
        self.check_sync('Edit under 1.0.2')
        self.assertIn('Up to date: Skillarium 1.0.2', self.skillarium('self-update'))
        self.assertIn(f'ROLLED BACK: Skillarium 1.0.2 -> {old_engine.VERSION}', self.skillarium('rollback'))
        self.check_sync('Edit after the rollback')
        self.update(old_engine.VERSION)
        self.publish_new('1.0.3')
        self.update('1.0.3')

    def test_a_pre_release_leaves_the_stable_channel_alone(self):
        self.update(BRIDGE)
        self.publish_new('1.0.0-beta.1', prerelease=True)
        self.assertIn(f'Up to date: Skillarium {BRIDGE} (stable)', self.skillarium('self-update'))
        self.assertEqual(self.installed(), [old_engine.VERSION, BRIDGE])
        # Asked for once, it stays on the stable channel too, until the release itself comes.
        self.skillarium('install', '-Version' if WINDOWS else '--version', '1.0.0-beta.1')
        self.assertIn('Up to date: Skillarium 1.0.0-beta.1 (stable)', self.skillarium('self-update'))
        self.publish_new('1.0.0-beta.2', prerelease=True)
        self.update('1.0.0-beta.1')
        self.publish_new('1.0.0')
        self.update('1.0.0')

    def test_the_beta_channel_follows_pre_releases(self):
        self.publish_new('1.0.0-beta.1', prerelease=True)
        # What `self-update --channel beta` of 0.2.3 leaves; the schedule goes on by it.
        (self.home / 'channel').write_text('beta\n', encoding='utf-8')
        self.update('1.0.0-beta.1')
        self.assertIn('Skillarium: 1.0.0-beta.1 (beta)', self.skillarium('status'))
        self.scheduled('sync-hidden')
        self.check_sync('Edit under the pre-release')
        # Rolled back, it is skipped; the next one is not.
        self.assertIn(f'ROLLED BACK: Skillarium 1.0.0-beta.1 -> {old_engine.VERSION}', self.skillarium('rollback'))
        self.update(old_engine.VERSION)
        for version in ('1.0.0-beta.2', '1.0.0-beta.10', '1.0.0'):
            self.publish_new(version, prerelease='-' in version)
            self.update(version)

    def test_a_client_that_does_not_start_here_never_becomes_current(self):
        self.publish_new('1.0.0')
        self.update('1.0.0')
        self.scheduled('sync-hidden')
        self.publish_new('1.0.1', program=DEAD)
        for hour in range(2):
            self.scheduled('update-hidden', expected=1)
            self.assertEqual(self.version(), '1.0.0')
            self.check_sync(f'Hour {hour} with a dead release')
        self.assertIn('Skillarium 1.0.1 does not start on this computer', self.skillarium('self-update', expected=1))
        self.assertEqual(self.downloads('1.0.1'), 1)
        # There may be none for this system at all: that is no failure.
        self.publish_new('1.0.2', program=b'')
        self.update('1.0.0')
        self.assertIn('Skillarium 1.0.2 has no client for this system', self.skillarium('self-update'))
        self.assertIn('nothing installed', self.skillarium('install', expected=1))
        self.publish_new('1.0.3')
        self.update('1.0.3')
        self.assertEqual(self.installed(), [old_engine.VERSION, '1.0.0', '1.0.3'])
        # A rollback starts the client it returns to first.
        previous = self.home / 'versions' / '1.0.0' / client.PROGRAM
        good = previous.read_bytes()
        previous.write_bytes(DEAD)
        self.assertIn('Skillarium 1.0.0 does not start on this computer', self.skillarium('rollback', expected=1))
        self.assertEqual(self.version(), '1.0.3')
        self.assertFalse((self.home / 'skip').exists())
        previous.write_bytes(good)
        self.assertIn('ROLLED BACK: Skillarium 1.0.3 -> 1.0.0', self.skillarium('rollback'))

    def test_a_client_that_disappeared_is_named_and_installed_again(self):
        """An antivirus may take a program it does not know."""
        self.publish_new('1.0.0')
        self.update('1.0.0')
        (self.home / 'current' / client.PROGRAM).unlink()
        output = ' '.join(self.script(self.home / 'current' / 'scripts' / 'skillarium', 'status', expected=1).split())
        self.assertIn('client of Skillarium is missing' if WINDOWS else 'has no client for this machine', output)
        self.assertIn('INSTALLED: Skillarium 1.0.0', self.bootstrap('install'))
        self.assertIn('Skillarium: 1.0.0', self.skillarium('status'))
        self.scheduled('sync-hidden')

    def test_only_two_previous_versions_stay(self):
        versions = self.home / 'versions'
        # What killed installations left in versions/ goes too, but not what is being written.
        for name, age in (('.incoming-old', 7200), ('.incoming-new', 0)):
            (versions / name).mkdir()
            os.utime(versions / name, (time.time() - age,) * 2)
        for version in ('1.0.0', '1.0.1', '1.0.2'):
            self.publish_new(version)
            self.update(version)
        self.assertEqual(self.installed(), ['.incoming-new', '1.0.0', '1.0.1', '1.0.2'])

    def bootstrap(self, *args, expected=0):
        """The published script, run from memory on a machine that has nothing."""
        if WINDOWS:
            block = f"([scriptblock]::Create([IO.File]::ReadAllText('{client.ROOT / 'scripts' / 'skillarium.ps1'}')))"
            return self.run_command([POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
                                     f'& {block} {" ".join(args)}; exit $LASTEXITCODE'], expected)
        return self.run_command(['bash', '-c', 'bash -s -- "$@" < "$0"', str(client.ROOT / 'scripts' / 'skillarium.sh'), *args], expected)

    def test_a_first_installation(self):
        self.home = self.lib.root / 'new home'
        self.lib.env['SKILLARIUM_HOME'] = str(self.home)
        self.publish_new('1.0.0', corrupt=True)
        self.assertIn('hecksum mismatch', self.bootstrap('install', expected=1))
        self.assertFalse(self.home.exists())
        self.publish_new('1.0.1')
        self.assertIn('INSTALLED: Skillarium 1.0.1', self.bootstrap('install'))
        self.assertIn('Skillarium: 1.0.1', self.skillarium('status'))
        self.assertIn('Up to date', self.skillarium('self-update'))
        # Arguments reach the client through the command as they are.
        self.assertIn('ERROR: Not a skill library: ' + str(self.home), self.skillarium('policy', '--library', str(self.home), 'a', 'auto', expected=1))

    def test_the_script_of_a_pre_release_installs_the_newest_release(self):
        """releases/latest has an engine before 0.9.1 as long as there are only pre-releases of the new one."""
        self.publish_new('1.0.0-beta.1', prerelease=True)
        for name, arguments, version in (('new home', (), BRIDGE), ('beta home', ('-Channel' if WINDOWS else '--channel', 'beta'), '1.0.0-beta.1')):
            self.home = self.lib.root / name
            self.lib.env['SKILLARIUM_HOME'] = str(self.home)
            self.assertIn(f'INSTALLED: Skillarium {version}', self.bootstrap('install', *arguments))
            self.assertIn(f'Skillarium: {version}', self.skillarium('status'))

    def test_app_of_the_old_release_connects_a_library_with_the_new_engine(self):
        self.publish_new('1.0.0')
        self.update('1.0.0')
        output = self.script(self.home / 'current' / 'scripts' / 'setup-client', *(
            ['-Library', 'https://example.invalid/owner', '-TokenFile', 'none', '-FromApp'] if WINDOWS
            else ['--library', 'https://example.invalid/owner', '--token-file', 'none', '--from-app']), expected=1)
        self.assertIn('ERROR: Expected the library as https://host/owner/name.git', output)


if __name__ == '__main__':
    unittest.main()
