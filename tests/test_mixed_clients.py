"""The client of 0.2.3 (PowerShell or Bash) and today's client working with one library at
the same time: on different machines, and on one machine around an update.
"""
import json
import os
import shutil
import subprocess
import time
import unittest

import client
from client import WINDOWS
from fixture import POWERSHELL, Library
import old_engine

HAS_OLD_CLIENT = bool(POWERSHELL) if WINDOWS else all(shutil.which(tool) for tool in ('bash', 'jq', 'flock', 'curl'))


@unittest.skipUnless(HAS_OLD_CLIENT, 'the client of 0.2.3 needs PowerShell, or Bash with jq, flock and curl')
class MixedClientTests(unittest.TestCase):
    def setUp(self):
        self.lib = Library(self)
        self.lib.register()
        self.old_engine = old_engine.extract(self.lib.root / 'engine 0.2.3')

    def station(self, name):
        home = self.lib.root / (name + ' home')
        home.mkdir()
        return self.lib.clone(name, name), home

    def environment(self, home):
        return dict(self.lib.env, HOME=str(home), USERPROFILE=str(home), LOCALAPPDATA=str(home / 'AppData' / 'Local'),
                    APPDATA=str(home / 'AppData' / 'Roaming'), XDG_CACHE_HOME=str(home / '.cache'),
                    XDG_CONFIG_HOME=str(home / '.config'), XDG_STATE_HOME=str(home / '.local' / 'state'))

    def old(self, repo, mode='sync'):
        if WINDOWS:
            return [POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
                    str(self.old_engine / 'install.ps1'), '-Library', str(repo), '-Mode', mode]
        return ['bash', str(self.old_engine / 'install.sh'), '--library', str(repo), f'--{mode}-only']

    def new(self, repo, mode='sync'):
        return client.installer(self.lib.engine, mode, library=repo)

    def start(self, command, home):
        return subprocess.Popen(command, env=self.environment(home), stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

    def finish(self, process, expected=0):
        output = process.communicate(timeout=120)[0].decode('utf-8', 'replace')
        if expected is not None:
            self.assertEqual(process.returncode, expected, output)
        return output

    def write(self, home, name, text):
        (self.lib.installed(home=home) / name).write_text(text, newline='\n')

    def test_two_machines_publish_at_the_same_time_and_receive_each_other(self):
        lib = self.lib
        stations = [(self.old, *self.station('oldbox')), (self.new, *self.station('newbox'))]
        for runner, repo, home in stations:
            self.finish(self.start(runner(repo), home))
        for turn in range(2):
            for number, (_, _, home) in enumerate(stations):
                self.write(home, f'turn-{turn}-{number}.md', f'{turn} {number}\n')
            for process in [self.start(runner(repo), home) for runner, repo, home in stations]:
                self.finish(process, expected=None)
            # Whoever lost the race to an outdated proposal repeats it with the next run.
            for runner, repo, home in stations * 2:
                self.finish(self.start(runner(repo), home))
        names = {f'turn-{turn}-{number}.md' for turn in range(2) for number in range(2)}
        published = lib.git(lib.remote, 'ls-tree', '--name-only', 'main:skills/first-skill').splitlines()
        self.assertLessEqual(names, set(published))
        for _, repo, home in stations:
            self.assertEqual(lib.git(repo, 'rev-parse', 'HEAD'), lib.main())
            self.assertLessEqual(names, {item.name for item in lib.installed(home=home).iterdir()})
            self.assertEqual(lib.git(repo, 'status', '--porcelain'), '')
        self.assertTrue(all(pull['merged'] for pull in lib.host.pulls.values()), lib.host.pulls)

    def test_one_machine_shares_state_and_links(self):
        repo, home = self.station('laptop')
        # Around an update the old hourly run, the old app and the new client may meet.
        for process in [self.start(command, home) for command in (self.old(repo, 'link'), self.new(repo, 'link'), self.old(repo, 'link'), self.new(repo, 'link'))]:
            self.finish(process)
        state = home / ('AppData/Local' if WINDOWS else '.local/state') / 'agent-skills' / 'bindings.json'
        links = json.loads(state.read_text(encoding='utf-8'))['links']
        expected = {os.path.normcase(os.path.realpath(self.lib.installed(catalog=catalog, home=home).parent) + os.sep + 'first-skill')
                    for catalog in ('.agents', '.claude')}
        found = {os.path.normcase(os.path.realpath(os.path.dirname(link)) + os.sep + os.path.basename(link)) for link in links}
        self.assertLessEqual(expected, found)
        for catalog in ('.agents', '.claude'):
            self.assertTrue(os.path.samefile(self.lib.installed(catalog=catalog, home=home), repo / 'skills' / 'first-skill'))

    def schedules(self, engine, runner):
        """The hourly schedules one client registers for a library and for the self-update, as text
        without what must differ: names, folders of the engine and the moment of the first run."""
        name = 'old' if engine == self.old_engine else 'new'
        repo, home = self.station(name)
        # Laid out as installed: enable-updates asks for the files of current.
        installed = self.lib.root / (name + ' installed') / 'current'
        shutil.copytree(engine, installed)
        env = dict(self.environment(home), SKILLARIUM_HOME=str(installed.parent))
        script = lambda path, *args: ([POWERSHELL, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', str(installed / (path + '.ps1')), *args]
                                      if WINDOWS else ['bash', str(installed / (path + '.sh')), *args])
        if WINDOWS:
            tasks = [f'Skillarium-Test-{name}-{os.urandom(4).hex()}-{kind}' for kind in ('sync', 'update')]
            env.update(SKILLARIUM_TASK_NAME=tasks[0], SKILLARIUM_UPDATE_TASK=tasks[1])
            for task in tasks:
                self.addCleanup(subprocess.run, ['schtasks', '/Delete', '/TN', task, '/F'], capture_output=True)
        else:
            tools = self.lib.root / (name + ' tools')
            tools.mkdir()
            (tools / 'systemctl').write_text('#!/bin/sh\necho "$@" >> "$HOME/systemctl.log"\n')
            (tools / 'systemctl').chmod(0o755)
            env['PATH'] = f'{tools}{os.pathsep}{env["PATH"]}'
        for command in (script('install', *(['-Library', str(repo), '-Mode', 'Install'] if WINDOWS else ['--library', str(repo), '--install'])),
                        script('scripts/skillarium', 'enable-updates')):
            result = subprocess.run(command, env=env, capture_output=True, text=True, encoding='utf-8', errors='replace')
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        if not WINDOWS:
            units = home / '.config' / 'systemd' / 'user'
            texts = {path.name: path.read_text() for path in units.iterdir()}
            texts['calls'] = (home / 'systemctl.log').read_text()
        else:
            texts = {}
            for kind, task in zip(('sync', 'update'), tasks):
                export = ('$x = [xml](Export-ScheduledTask -TaskName $env:TASK); foreach ($part in "Triggers", "Principals", "Settings", "Actions") '
                          '{ foreach ($node in $x.Task.$part.SelectNodes(".//*[not(*)]")) { $node.ParentNode.LocalName + "/" + $node.LocalName + "=" + $node.InnerText } }; '
                          '"Description=" + $x.Task.RegistrationInfo.Description')
                result = subprocess.run([POWERSHELL, '-NoProfile', '-NonInteractive', '-Command', export], env=dict(env, TASK=task),
                                        capture_output=True, text=True, encoding='utf-8', errors='replace')
                lines = [line for line in result.stdout.splitlines() if '/StartBoundary=' not in line]
                self.assertTrue(any('wscript.exe' in line for line in lines), result.stdout + result.stderr)
                texts[kind] = '\n'.join(sorted(lines))
        # Windows spells the temporary folder both ways: with 8.3 names and without.
        for spelling in (str(installed.parent), os.path.realpath(installed.parent)):
            texts = {key: text.replace(spelling, '<home>') for key, text in texts.items()}
        return texts

    def test_schedules_are_those_of_the_older_client(self):
        self.maxDiff = None
        self.assertEqual(self.schedules(self.lib.engine, self.new), self.schedules(self.old_engine, self.old))

    def test_one_clone_is_never_synchronized_by_both_at_once(self):
        repo, home = self.station('laptop')
        self.finish(self.start(self.new(repo), home))
        # The push waits in a hook, and with it whoever holds the lock of the clone.
        started = self.lib.root / 'push started'
        hook = repo / '.git' / 'hooks' / 'pre-push'
        hook.parent.mkdir(exist_ok=True)
        hook.write_text(f'#!/bin/sh\n: > "{started.as_posix()}"\nsleep 6\n', newline='\n')
        hook.chmod(0o755)
        for number, (first, second) in enumerate([(self.old, self.new), (self.new, self.old)]):
            self.write(home, f'edit-{number}.md', 'text\n')
            holder = self.start(first(repo), home)
            deadline = time.monotonic() + 60
            while not started.exists() and time.monotonic() < deadline:
                time.sleep(0.1)
            self.assertTrue(started.exists())
            self.assertIn('skipped', self.finish(self.start(second(repo), home)))
            self.assertIn('PUBLISHED', self.finish(holder))
            started.unlink()


if __name__ == '__main__':
    unittest.main()
