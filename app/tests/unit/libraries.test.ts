// Which library the app starts the client from (main/libraries.ts).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configuredEntries } from '../../../client/src/index.ts';
import { connectedLibraries, locate } from '../../main/libraries.ts';

const library = (name: string, folder: string) => ({ name, path: folder, url: '' });

test('the connected libraries come from "libraries", or from the legacy "library"', () => {
  assert.deepStrictEqual(configuredEntries({ libraries: [{ name: 'team', path: '/t', url: 'https://g/o/t.git' }, { path: '' }, { name: 'me', path: '/m' }] }),
    [{ name: 'team', path: '/t', url: 'https://g/o/t.git' }, { name: 'me', path: '/m', url: '' }]);
  assert.deepStrictEqual(configuredEntries({ library: '/old' }), [{ name: '', path: '/old', url: '' }]);
  // The list wins over the legacy key that newer engines keep for older apps.
  assert.deepStrictEqual(configuredEntries({ library: '/t', libraries: [{ name: 'team', path: '/t' }] }).map((item) => item.path), ['/t']);
  assert.deepStrictEqual(configuredEntries({}), []);
});

test('a configuration that cannot be read leaves the app without libraries, not without a window', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium-config-'));
  const saved = { APPDATA: process.env.APPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    fs.rmSync(home, { recursive: true, force: true });
  });
  Object.assign(process.env, { APPDATA: home, XDG_CONFIG_HOME: home });
  assert.deepStrictEqual(connectedLibraries(), []);
  const folder = path.join(home, process.platform === 'win32' ? 'Skillarium' : 'skillarium');
  fs.mkdirSync(folder);
  // A byte order mark, as Windows tools leave it.
  fs.writeFileSync(path.join(folder, 'config.json'), '\uFEFF{"library": "/old"}');
  assert.deepStrictEqual(connectedLibraries(), [library('', '/old')]);
  fs.writeFileSync(path.join(folder, 'config.json'), '{"libraries": [');
  assert.deepStrictEqual(connectedLibraries(), []);
});

test('the client starts from the override or the first reachable connected library', () => {
  const libraries = [library('a', '/a'), library('b', '/b')];
  const reachable = (set: string[]) => (folder: string) => set.includes(folder);
  assert.strictEqual(locate({ libraries, check: reachable(['/a', '/b']) }).base, '/a');
  // An unreachable first library does not stop the others.
  assert.strictEqual(locate({ libraries, check: reachable(['/b']) }).base, '/b');
  assert.strictEqual(locate({ libraries, check: reachable([]) }).base, null);
  assert.strictEqual(locate({ override: '/x', libraries, check: reachable(['/x']) }).base, '/x');
  assert.strictEqual(locate({ override: '/x', libraries, check: reachable(['/a']) }).base, null);
});

test('an override may name a connected library, as in the command', () => {
  const libraries = [library('a', '/a'), library('team', '/t')];
  const located = locate({ override: 'team', libraries, check: (folder) => folder === '/t' });
  assert.strictEqual(located.base, '/t');
  assert.strictEqual(locate({ override: 'gone', libraries, check: () => false }).base, null);
});
