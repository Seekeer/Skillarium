// Which library the app starts the client from (main/libraries.ts).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connectedLibraries } from '../../main/client.ts';
import { locate } from '../../main/libraries.ts';

const library = (name: string, folder: string) => ({ name, path: folder, url: '' });

test('the connected libraries come from "libraries", or from the legacy "library"; the app starts without them', (t) => {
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
  const read = (text: string) => {
    fs.writeFileSync(path.join(folder, 'config.json'), text);
    return connectedLibraries();
  };
  assert.deepStrictEqual(read(JSON.stringify({ libraries: [{ name: 'team', path: '/t', url: 'https://g/o/t.git' }, { path: '' }, null, { name: 'me', path: '/m' }] })),
    [{ name: 'team', path: '/t', url: 'https://g/o/t.git' }, { name: 'me', path: '/m', url: '' }]);
  // A byte order mark, as Windows tools leave it.
  assert.deepStrictEqual(read('\uFEFF{"library": "/old"}'), [library('', '/old')]);
  // The list wins over the legacy key that newer engines keep for older apps.
  assert.deepStrictEqual(read('{"library": "/t", "libraries": [{"name": "team", "path": "/t"}]}'), [library('team', '/t')]);
  for (const text of ['{}', 'null', '{"libraries": [', '{"libraries": []}']) assert.deepStrictEqual(read(text), [], text);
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
