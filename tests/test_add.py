"""`skillarium add` of the client: an own folder and a skill of an external source, on a
machine without Python. The server then maintains what the client registered.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import unittest

import client
from client import WINDOWS
from fixture import Library


class AddTests(unittest.TestCase):
    def setUp(self):
        self.lib = Library(self)
        self.lib.register()
        self.client = self.lib.clone('client', 'laptop')
        # The engine as installed: `add` goes through the skillarium command.
        home = self.lib.root / 'skillarium'
        client.copy_engine(home / 'versions' / '9.9.9')
        (home / 'versions' / '9.9.9' / 'VERSION').write_text('9.9.9\n')
        if WINDOWS:
            subprocess.run(['cmd', '/c', 'mklink', '/J', str(home / 'current'), str(home / 'versions' / '9.9.9')],
                           check=True, capture_output=True)
            self.addCleanup(os.rmdir, home / 'current')
        else:
            (home / 'current').symlink_to('versions/9.9.9')
        # Git and the system, nothing else: any Python found here would answer with a failure.
        shims = self.lib.root / 'no python'
        shims.mkdir()
        for name in ('python', 'python3', 'py'):
            path = shims / (name + ('.cmd' if WINDOWS else ''))
            path.write_text('@exit /b 98\r\n' if WINDOWS else '#!/bin/sh\nexit 98\n')
            path.chmod(0o755)
        system = [os.path.join(os.environ['SystemRoot'], 'System32')] if WINDOWS else ['/usr/bin', '/bin']
        git = Path(shutil.which('git')).parent
        # Under Git Bash the inner git.exe is found first; it needs the folders its wrapper adds.
        git = next((folder / 'cmd' for folder in git.parents if (folder / 'cmd' / 'git.exe').is_file()), git)
        path = [str(shims), str(git), *system]
        self.env = dict(self.lib.env, SKILLARIUM_HOME=str(home), SKILLARIUM_LIBRARY=str(self.client), PATH=os.pathsep.join(path))
        self.engine = home / 'current'

    def add(self, *args, expected=0):
        result = subprocess.run(client.command(self.engine, 'add', *args), env=self.env, capture_output=True, text=True,
                                encoding='utf-8', stdin=subprocess.DEVNULL)
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, expected, output)
        return output

    def folder(self, name='Папка с другим именем'):
        folder = self.lib.root / name
        folder.mkdir()
        (folder / 'SKILL.md').write_text('---\nname: my-local\ndescription: Our own script\n---\nRun scripts/run.sh', newline='\n')
        (folder / 'scripts').mkdir()
        (folder / 'scripts/run.sh').write_bytes(b'#!/bin/sh\necho local\n')
        (folder / 'binary.dat').write_bytes(b'\x00\xff\r\n')
        return folder

    def published(self, *path):
        return subprocess.run(['git', '-C', str(self.lib.remote), 'cat-file', 'blob', 'main:' + '/'.join(path)],
                              capture_output=True, check=True).stdout

    # --- own folder ------------------------------------------------------------------------
    def test_own_folder_is_copied_and_published(self):
        lib = self.lib
        source = self.folder()
        # The byte order mark some Windows editors write is no part of the text, but of the content.
        content = b'\xef\xbb\xbf' + (source / 'SKILL.md').read_bytes()
        (source / 'SKILL.md').write_bytes(content)
        (source / '.gitignore').write_text('scratch.tmp\n')
        (source / 'scratch.tmp').write_text('local scratch file')
        output = self.add(str(source))
        self.assertIn('Проверка пройдена: my-local', output)
        self.assertIn('Опубликован коммит', output)
        self.assertIn('Пропущено по правилам Git ignore: scratch.tmp', output)
        self.assertEqual(self.published('skills/my-local/binary.dat'), b'\x00\xff\r\n')
        self.assertEqual(self.published('skills/my-local/SKILL.md'), content)
        self.assertNotIn('scratch.tmp', lib.git(lib.remote, 'ls-tree', '-r', '--name-only', 'main'))
        self.assertTrue((source / 'SKILL.md').exists())
        self.assertTrue(lib.installed('my-local').exists())
        lib.manage('maintain', '--apply-auto')
        self.assertEqual(lib.registry()['skills']['my-local']['source']['kind'], 'local')

    def test_dry_run_and_no_publish(self):
        source = self.folder()
        head = self.lib.git(self.client, 'rev-parse', 'HEAD')
        self.lib.remote.rename(self.lib.root / 'offline.git')
        self.assertIn('без изменений', self.add(str(source), '--dry-run'))
        self.assertFalse((self.client / 'skills/my-local').exists())
        self.assertIn('Публикация отключена', self.add(str(source), '--no-publish'))
        self.assertTrue((self.client / 'skills/my-local/scripts/run.sh').is_file())
        self.assertEqual(self.lib.git(self.client, 'rev-parse', 'HEAD'), head)

    def test_invalid_folders_and_existing_names_are_refused_before_copying(self):
        source = self.folder()
        self.assertIn('не нужны', self.add(str(source), '--policy', 'auto', expected=1))
        for text, error in [('No frontmatter', 'Missing SKILL.md frontmatter'),
                            ('---\nname: ../unsafe\ndescription: Example\n---\n', 'Invalid skill name'),
                            ('---\nname: my-local\n---\n', 'Missing description'),
                            ('---\nname: first-skill\ndescription: Example\n---\n', 'already registered')]:
            with self.subTest(error=error):
                (source / 'SKILL.md').write_text(text)
                self.assertIn(error, self.add(str(source), expected=1))
        self.assertIn('SKILL.md', self.add(str(self.lib.root / 'upstream'), expected=1))
        self.assertEqual(self.lib.git(self.client, 'status', '--porcelain'), '')

    # --- external source -----------------------------------------------------------------------
    def external(self, name='shared-tool'):
        """A skill whose bytes and modes a checkout on Windows would change."""
        folder = self.lib.write_skill(name, 'external one\n')
        (folder / 'run.sh').write_bytes(b'#!/bin/sh\necho one\n')
        (folder / 'a').mkdir(exist_ok=True)
        (folder / 'a' / 'z.txt').write_bytes(b'last\n')
        (self.lib.upstream / '.gitattributes').write_text('* text=auto\n')
        self.lib.git(self.lib.upstream, 'add', '-A')
        self.lib.git(self.lib.upstream, 'update-index', '--chmod=+x', f'skills/{name}/run.sh')
        self.lib.git(self.lib.upstream, 'commit', '-q', '-m', 'External skill')
        return self.lib.upstream.as_uri()

    def test_external_skill_is_registered_exactly_as_the_server_reads_it(self):
        lib = self.lib
        url = self.external()
        lib.git(self.client, 'config', 'core.autocrlf', 'true')
        self.assertIn('несколько скиллов: skills/first-skill, skills/shared-tool', self.add(url, '--policy', 'auto', expected=1))
        self.assertIn('--policy auto', self.add(url, '--path', 'skills/shared-tool', expected=1))
        self.assertIn('указано имя shared-tool', self.add(url, '--path', 'skills/shared-tool', '--name', 'other', expected=1))
        self.assertIn('без изменений', self.add(url, '--path', 'skills/shared-tool', '--dry-run'))
        head = lib.main()
        output = self.add(url, '--path', 'skills/shared-tool', '--policy', 'auto')
        self.assertIn('Registered: shared-tool', output)
        self.assertNotEqual(lib.main(), head)
        self.assertEqual(lib.git(lib.remote, 'log', '-1', '--format=%an|%s', 'main^2'), 'agent-skills/laptop|Register external skill shared-tool')
        self.assertEqual(lib.main('skills/shared-tool'), lib.main('upstream/shared-tool'))
        self.assertIn('100755', lib.git(lib.remote, 'ls-tree', 'main', 'skills/shared-tool/run.sh'))
        self.assertEqual(self.published('skills/shared-tool/run.sh'), b'#!/bin/sh\necho one\n')
        entry = lib.registry()['skills']['shared-tool']
        self.assertEqual(entry['source'], dict(kind='git', url=url, path='skills/shared-tool', ref='refs/heads/main'))
        self.assertEqual(entry['revision'], lib.git(lib.upstream, 'rev-parse', 'HEAD'))
        self.assertIn('already registered', self.add(url, '--path', 'skills/shared-tool', '--policy', 'auto', expected=1))
        if WINDOWS:
            return  # Python sees no executable bits here; servers run on Linux
        # The server finds nothing to correct: its own hashes of the same source are the same.
        registry = lib.show('sources.json')
        lib.pull(lib.server)
        self.assertIn('shared-tool: unchanged', lib.manage('maintain', '--apply-auto'))
        self.assertEqual(lib.show('sources.json'), registry)

    def test_an_interrupted_registration_is_repeated_without_duplicates(self):
        lib = self.lib
        url = self.external()
        lib.host.faults.update(auth=10)
        self.assertIn('rejected access', self.add(url, '--path', 'skills/shared-tool', '--policy', 'confirm', expected=1))
        lib.host.faults.clear()
        lib.host.faults.update(create_lost=1)
        self.add(url, '--path', 'skills/shared-tool', '--policy', 'confirm')
        pulls = [pull for pull in lib.host.pulls.values() if 'register-shared-tool' in pull['head']]
        self.assertEqual([pull['merged'] for pull in pulls], [True])
        self.assertFalse(lib.registry()['skills']['shared-tool']['auto_update'])

    def test_missing_sources_and_wrong_links_are_explained(self):
        for link, reason in [((self.lib.root / 'nowhere').as_uri(), 'недоступен'), ('not a link', 'Нужна ссылка https'),
                             ('http://example.org/o/r', 'https')]:
            self.assertIn(reason, self.add(link, '--policy', 'auto', expected=1))

    def test_library_is_chosen_by_name(self):
        config = json.dumps({'libraries': [{'name': 'other', 'path': str(self.lib.server), 'url': ''},
                                           {'name': 'mine', 'path': str(self.client), 'url': ''}]})
        folder = Path(self.env['APPDATA'], 'Skillarium') if WINDOWS else Path(self.env['XDG_CONFIG_HOME'], 'skillarium')
        folder.mkdir(parents=True)
        (folder / 'config.json').write_text(config, encoding='utf-8')
        del self.env['SKILLARIUM_LIBRARY']
        self.add(str(self.folder()), '--library', 'mine', '--no-publish')
        self.assertTrue((self.client / 'skills/my-local').is_dir())
        self.assertFalse((self.lib.server / 'skills/my-local').exists())
        self.assertIn('Not a skill library', self.add(str(self.lib.root), '--library', 'nowhere', expected=1))


if __name__ == '__main__':
    unittest.main()
