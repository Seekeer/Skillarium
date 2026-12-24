#!/usr/bin/env python3
"""Builds the app of this system for a release: python release/build_app.py

    Windows  app/dist-app/Skillarium-Setup-<version>.exe   (NSIS, for the current user)
    Linux    app/dist-app/Skillarium-<version>.AppImage

The version is the one of app/package.json. The app carries the engine at HEAD with the client
of its system, which client/build.py has built before. It needs Node.js (npm ci in app/) and
Rust; on Linux also the packages of WebKitGTK, see .github/workflows/tests.yml.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess

import build_engine

APP = build_engine.ROOT / 'app'
BUILT = APP / 'src-tauri' / 'target' / 'release' / 'bundle'


def main():
    version = json.loads((APP / 'package.json').read_text(encoding='utf-8'))['version']
    engine = APP / 'build' / 'engine'
    shutil.rmtree(engine, ignore_errors=True)
    build_engine.stage(version, engine)
    kind, pattern, name = (('nsis', '*-setup.exe', f'Skillarium-Setup-{version}.exe') if os.name == 'nt'
                           else ('appimage', '*.AppImage', f'Skillarium-{version}.AppImage'))
    shutil.rmtree(BUILT / kind, ignore_errors=True)
    npx = shutil.which('npx')
    subprocess.run([npx, 'vite', 'build'], cwd=APP, check=True)
    subprocess.run([npx, 'tauri', 'build', '--bundles', kind, '--config', 'src-tauri/release.conf.json'], cwd=APP, check=True)
    [bundle] = (BUILT / kind).glob(pattern)
    target = APP / 'dist-app' / name
    target.parent.mkdir(exist_ok=True)
    shutil.copy2(bundle, target)
    print(f'{target.relative_to(build_engine.ROOT).as_posix()}  {target.stat().st_size} bytes')


if __name__ == '__main__':
    main()
