"""Skillarium 0.2.3 as it was released: the last engine written in PowerShell and Bash.

fixtures/skillarium-engine-0.2.3.zip is the archive release/build_engine.py makes at
cdd3f7b. Tests install it to update from it and roll back to it, run it next to the new
client, and put it into a library of the legacy layout (the engine inside the library).
"""
import hashlib
import json
from pathlib import Path
import zipfile

VERSION = '0.2.3'
ARCHIVE = Path(__file__).resolve().parent / 'fixtures' / f'skillarium-engine-{VERSION}.zip'
# Client files such a library carries (server/absorb_updater.py: CLIENT_FILES).
CLIENT_FILES = ('install.sh', 'install.ps1', 'scripts/client.sh', 'scripts/locate.sh', 'scripts/locate.ps1',
                'scripts/client.ps1', 'scripts/sync-hidden.vbs', 'projects.sh', 'projects.ps1',
                'scripts/bindings.sh', 'scripts/bindings.ps1', 'scripts/bridge.sh', 'scripts/bridge.ps1',
                'README.md', '.gitattributes')


def files():
    """(path, mode, bytes) of the engine, as build_engine.build takes them."""
    with zipfile.ZipFile(ARCHIVE) as archive:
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
