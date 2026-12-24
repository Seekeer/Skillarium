"""Engine release archives: content, executable bits, determinism and feed."""
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

import client
from client import ROOT
from fake_releases import build_engine


class ReleaseTests(unittest.TestCase):
    def run_build(self, out, *args, version=None):
        version = version or json.loads((ROOT / 'app' / 'package.json').read_text(encoding='utf-8'))['version']
        return version, subprocess.run([sys.executable, str(ROOT / 'release' / 'build_engine.py'), '--version', version,
                                        '--out', str(out), *args], capture_output=True, text=True, encoding='utf-8')

    def test_archives_feed_and_determinism(self):
        files = [*build_engine.engine_files(), *((name, 0o755, name.encode()) for names in build_engine.CLIENTS.values() for name in names)]
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            version = '1.2.3'
            for folder in (first, second):
                build_engine.build(version, Path(folder), files=files)
            base = f'skillarium-engine-{version}'
            for name in (base + '.tar.gz', base + '.zip'):
                self.assertEqual((Path(first) / name).read_bytes(), (Path(second) / name).read_bytes(), name)
            with tarfile.open(Path(first) / (base + '.tar.gz')) as archive:
                linux = archive.getnames()
                self.assertEqual(archive.extractfile('VERSION').read().decode().strip(), version)
                for name in ('install.sh', *build_engine.CLIENTS['linux']):
                    self.assertTrue(archive.getmember(name).mode & 0o111, name)
            with zipfile.ZipFile(Path(first) / (base + '.zip')) as archive:
                windows = archive.namelist()
            # Each system gets its own clients; everything else is the same.
            common = set(linux) & set(windows)
            self.assertEqual(set(linux) - common, set(build_engine.CLIENTS['linux']))
            self.assertEqual(set(windows) - common, set(build_engine.CLIENTS['windows']))
            self.assertIn('server/manage.py', common)
            self.assertIn('client/skills/review-skill-updates/SKILL.md', common)
            self.assertFalse([name for name in common if name.startswith(('app/', 'tests/', 'skills/', 'client/src/'))], common)
            # The clients before 0.9.0 read latest.json.
            self.assertEqual((Path(first) / 'latest.json').read_bytes(), (Path(first) / 'feed.json').read_bytes())
            feed = json.loads((Path(first) / 'feed.json').read_text(encoding='utf-8'))
            self.assertEqual(feed['version'], version)
            self.assertEqual(feed['format'], {'min': 1, 'max': 1})
            self.assertEqual((Path(first) / 'skillarium.sh').read_bytes(),
                             subprocess.run(['git', '-C', str(ROOT), 'show', 'HEAD:scripts/skillarium.sh'],
                                            check=True, capture_output=True).stdout)
            self.assertTrue((Path(first) / 'skillarium.ps1').is_file())
            for platform, file in (('linux', base + '.tar.gz'), ('windows', base + '.zip')):
                entry = feed['engine'][platform]
                self.assertEqual(entry['file'], file)
                self.assertTrue(entry['url'].endswith(f'/v{version}/{file}'))
                self.assertEqual(entry['sha512'], hashlib.sha512((Path(first) / file).read_bytes()).hexdigest())

    def test_the_app_before_1_0_finds_the_new_installers(self):
        with tempfile.TemporaryDirectory() as folder:
            out, version = Path(folder), '1.2.3-beta.1'
            names = {'latest.yml': f'Skillarium-Setup-{version}.exe', 'latest-linux.yml': f'Skillarium-{version}.AppImage'}
            for name in names.values():
                (out / name).write_bytes(name.encode())
            build_engine.build(version, out, apps=names.values(), files=[*build_engine.engine_files()])
            for feed, name in names.items():
                lines = dict(line.strip().removeprefix('- ').split(': ', 1) for line in (out / feed).read_text(encoding='utf-8').splitlines()
                             if ': ' in line)
                digest = base64.b64encode(hashlib.sha512(name.encode()).digest()).decode()
                self.assertEqual(lines, {'version': version, 'url': name, 'size': str(len(name)), 'path': name, 'sha512': digest})

    def test_a_release_needs_the_clients_of_all_systems(self):
        missing = [name for names in build_engine.CLIENTS.values() for name in names if not (ROOT / name).is_file()]
        if not missing:
            self.skipTest('All clients are built here')
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / 'out'
            result = self.run_build(out)[1]
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('is not built: run client/build.py on its system', result.stderr)
            self.assertFalse(out.exists())

    def test_the_app_carries_the_client_of_its_system(self):
        with tempfile.TemporaryDirectory() as folder:
            version = json.loads((ROOT / 'app' / 'package.json').read_text(encoding='utf-8'))['version']
            subprocess.run([sys.executable, str(ROOT / 'release' / 'build_engine.py'), '--version', version, '--stage', folder],
                           check=True, capture_output=True)
            clients = [path.relative_to(folder).as_posix() for path in (Path(folder) / 'client' / 'dist').iterdir()]
            self.assertEqual(clients, [client.PROGRAM])
            shown = subprocess.run([str(Path(folder) / client.PROGRAM), '--version'], capture_output=True, text=True)
            self.assertEqual(shown.stdout.strip(), version)

    def test_version_must_match_the_app(self):
        with tempfile.TemporaryDirectory() as out:
            result = self.run_build(out, version='99.0.0')[1]
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('app/package.json has version', result.stderr)


if __name__ == '__main__':
    unittest.main()
