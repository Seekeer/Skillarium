#!/usr/bin/env python3
"""Builds the client into client/dist, where an engine folder has it.

    python client/build.py [--target aarch64-unknown-linux-musl]

    Windows  client/dist/skillarium.exe
    Linux    client/dist/skillarium-x86_64 or skillarium-aarch64: static programs (musl)
             that need nothing of the system; the target comes from `rustup target add`

It needs Rust (client/rust-toolchain.toml) and the linker of the system: Visual C++ on
Windows, musl-gcc (musl-tools) on Linux.
"""
import argparse
import os
from pathlib import Path
import platform
import shutil
import subprocess

ROOT = Path(__file__).resolve().parent
DIST = ROOT / 'dist'


def default_target():
    return 'x86_64-pc-windows-msvc' if os.name == 'nt' else f'{platform.machine()}-unknown-linux-musl'


def program(target=None):
    """The built client of a target."""
    target = target or default_target()
    return DIST / ('skillarium.exe' if 'windows' in target else 'skillarium-' + target.split('-')[0])


def build(target=None):
    target = target or default_target()
    subprocess.run(['cargo', 'build', '--release', '--locked', '--target', target], cwd=ROOT, check=True)
    result = program(target)
    DIST.mkdir(exist_ok=True)
    built = ROOT / 'target' / target / 'release' / ('skillarium.exe' if 'windows' in target else 'skillarium')
    # A new file: the old one may be running, and Linux refuses to write into it.
    temporary = result.with_name(result.name + '.new')
    shutil.copy2(built, temporary)
    temporary.chmod(0o755)
    os.replace(temporary, result)
    print(f'{result.relative_to(ROOT.parent).as_posix()}  {result.stat().st_size} bytes', flush=True)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--target')
    build(parser.parse_args().target)
