"""Runs the tests in several processes at once and prints only what failed.

    python tests/parallel.py [-j 4] [--part 1/2] [test_sync test_server.ServerTests ...]

Every test has its own temporary folders, ports and task names, so tests do not affect each
other: each one is a job of its own. Without names all test modules run; --part takes every
n-th test, so several machines can share them.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest

TESTS = Path(__file__).resolve().parent
LIMIT = 600  # seconds for one test; a hanging one must not hang the others


def cases(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from cases(item)
        else:
            yield item


def run(name):
    start = time.monotonic()
    command = [sys.executable, '-m', 'unittest', name]
    try:
        result = subprocess.run(command, cwd=TESTS, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=LIMIT)
    except subprocess.TimeoutExpired:
        result = subprocess.CompletedProcess(command, 1, '', f'No result in {LIMIT} seconds\n')
    if result.returncode:
        print(f'FAIL {name}', flush=True)
    return name, result, time.monotonic() - start


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('-j', '--jobs', type=int, default=os.cpu_count() or 4)
    parser.add_argument('--part', default='1/1')
    parser.add_argument('names', nargs='*')
    args = parser.parse_args()
    start = time.monotonic()
    os.chdir(TESTS)
    sys.path.insert(0, str(TESTS))
    import client  # noqa: F401  builds the client once, before the processes start
    loader = unittest.TestLoader()
    suite = loader.loadTestsFromNames(args.names or [item.stem for item in sorted(TESTS.glob('test_*.py'))])
    if loader.errors:
        print('\n'.join(loader.errors))
        return 1
    skipped, names = 0, []
    for case in cases(suite):
        method = getattr(case, case._testMethodName)
        if getattr(case, '__unittest_skip__', False) or getattr(method, '__unittest_skip__', False):
            skipped += 1
        else:
            names.append(case.id())
    part, parts = map(int, args.part.split('/'))
    names = names[part - 1::parts]
    with ThreadPoolExecutor(args.jobs) as pool:
        results = list(pool.map(run, names))
    failed = [item for item in results if item[1].returncode]
    for name, result, _ in failed:
        print('=' * 70 + f'\n{name}\n' + result.stdout + result.stderr)
    slowest = ', '.join(f'{name.rsplit(".", 1)[-1]} {seconds:.0f}s' for name, _, seconds in sorted(results, key=lambda item: -item[2])[:3])
    print(f'{len(names)} tests in {time.monotonic() - start:.0f}s: {len(failed)} failed, {skipped} skipped here. Slowest: {slowest}')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
