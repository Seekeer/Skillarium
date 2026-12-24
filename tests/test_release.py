"""Engine release archives: content, executable bits, determinism and feed."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

from client import ROOT
import old_engine

LATEST = ROOT / 'release' / 'latest.json'
RELEASES = 'https://github.com/Seekeer/Skillarium/releases/download'


def latest_json(version='0.2.4', tag=None):
    entry = {'url': f'{RELEASES}/{tag or "v" + version}/engine', 'sha512': '0' * 128, 'size': 1}
    return json.dumps({'version': version, 'engine': {'linux': entry, 'windows': entry}}).encode()


class ReleaseTests(unittest.TestCase):
    def run_build(self, out, *args, version=None):
        version = version or json.loads((ROOT / 'app' / 'package.json').read_text(encoding='utf-8'))['version']
        return version, subprocess.run([sys.executable, str(ROOT / 'release' / 'build_engine.py'), '--version', version,
                                        '--out', str(out), *args], capture_output=True, text=True, encoding='utf-8')

    def build(self, out, latest):
        version, result = self.run_build(out, '--latest', str(latest))
        self.assertEqual(result.returncode, 0, result.stderr)
        return version

    def test_archives_feed_and_determinism(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            latest = Path(second) / 'of 0.2.4.json'
            latest.write_bytes(latest_json())
            version = self.build(Path(first), latest)
            self.build(Path(second), latest)
            base = f'skillarium-engine-{version}'
            for name in (base + '.tar.gz', base + '.zip'):
                self.assertEqual((Path(first) / name).read_bytes(), (Path(second) / name).read_bytes(), name)
            with tarfile.open(Path(first) / (base + '.tar.gz')) as archive:
                names = archive.getnames()
                self.assertEqual(archive.extractfile('VERSION').read().decode().strip(), version)
                self.assertTrue(archive.getmember('install.sh').mode & 0o111)
                archive_mode = archive.getmember('client/dist/flock').mode
            self.assertIn('client/dist/skillarium.cjs', names)
            self.assertTrue(archive_mode & 0o111)
            self.assertIn('server/manage.py', names)
            self.assertIn('client/skills/review-skill-updates/SKILL.md', names)
            self.assertFalse([name for name in names if name.startswith(('app/', 'tests/', 'skills/', 'client/src/'))], names)
            with zipfile.ZipFile(Path(first) / (base + '.zip')) as archive:
                self.assertEqual(sorted(archive.namelist()), sorted(names))
            self.assertEqual((Path(first) / 'latest.json').read_bytes(), latest_json())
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

    def test_version_must_match_the_app(self):
        with tempfile.TemporaryDirectory() as out:
            result = self.run_build(out, version='99.0.0')[1]
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('app/package.json has version', result.stderr)

    def test_latest_json_names_the_last_release_without_node(self):
        with tempfile.TemporaryDirectory() as folder:
            latest, out = Path(folder) / 'latest.json', Path(folder) / 'out'
            for data, reason in ((None, 'Release v0.2.4 first'), (latest_json('0.2.3'), 'names 0.2.3'),
                                 (latest_json('0.3.0'), 'names 0.3.0'), (latest_json(tag='v0.3.0'), 'is not in the release v0.2.4')):
                if data:
                    latest.write_bytes(data)
                result = self.run_build(out, '--latest', str(latest))[1]
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(reason, result.stderr)
                self.assertFalse(out.exists())

    @unittest.skipUnless(LATEST.is_file(), 'v0.2.4 is not released yet')
    def test_the_update_tests_use_the_engine_named_by_latest_json(self):
        feed = json.loads(LATEST.read_text(encoding='utf-8'))
        self.assertEqual(feed['version'], old_engine.BRIDGE)
        fixture = old_engine.archive_path(old_engine.BRIDGE).read_bytes()
        self.assertEqual(hashlib.sha512(fixture).hexdigest(), feed['engine']['windows']['sha512'])


if __name__ == '__main__':
    unittest.main()
