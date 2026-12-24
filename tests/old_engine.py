"""The engines written in PowerShell and Bash, as they were released.

fixtures/skillarium-engine-<version>.zip is the archive of that release on GitHub. 0.2.3
knows nothing of Node.js; 0.9.0 brings it before it hands over to the TypeScript client.
Tests install them to update from them and roll back to them, run 0.2.3 next to the new
client, and put it into a library of the legacy layout (the engine inside the library).
"""
import hashlib
import json
from pathlib import Path
import zipfile

VERSION = '0.2.3'
BRIDGE = '0.9.0'
# Client files such a library carries (server/absorb_updater.py: CLIENT_FILES).
CLIENT_FILES = ('install.sh', 'install.ps1', 'scripts/client.sh', 'scripts/locate.sh', 'scripts/locate.ps1',
                'scripts/client.ps1', 'scripts/sync-hidden.vbs', 'projects.sh', 'projects.ps1',
                'scripts/bindings.sh', 'scripts/bindings.ps1', 'scripts/bridge.sh', 'scripts/bridge.ps1',
                'README.md', '.gitattributes')


def archive_path(version):
    return Path(__file__).resolve().parent / 'fixtures' / f'skillarium-engine-{version}.zip'


def files(version=VERSION):
    """(path, mode, bytes) of the engine, as build_engine.build takes them."""
    with zipfile.ZipFile(archive_path(version)) as archive:
        return [(item.filename, (item.external_attr >> 16) & 0o777, archive.read(item))
                for item in archive.infolist() if item.filename != 'VERSION']


def extract(folder):
    for name, mode, data in files():
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        path.chmod(mode)
    return folder


def add_to_library(folder):
    """The engine files and their manifest, as a library of the legacy layout has them."""
    content = {name: data for name, _, data in files()}
    for name in CLIENT_FILES:
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(content[name])
    hashes = {name: hashlib.sha256(content[name]).hexdigest() for name in CLIENT_FILES}
    manifest = dict(version=1, generator='agent-skills/client', files=hashes)
    (folder / '.agent-skills-client.json').write_text(json.dumps(manifest, indent=2, sort_keys=True) + '\n', newline='\n')
