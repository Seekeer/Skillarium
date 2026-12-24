// The packaged app lays the engine it carries out as versions/<version> + current.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deployBundledEngine } from '../src/engine.ts';

function bundle(root: string, version: string): string {
  const folder = path.join(root, `bundle-${version}`);
  fs.mkdirSync(path.join(folder, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'VERSION'), `${version}\n`);
  fs.writeFileSync(path.join(folder, 'scripts', 'client.ps1'), `# engine ${version}\n`);
  return folder;
}

test('the bundled engine becomes current and follows app updates', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium app engine '));
  try {
    const home = path.join(root, 'home');
    const current = await deployBundledEngine(bundle(root, '0.1.0'), home);
    assert.ok(current);
    assert.strictEqual(current, path.join(home, 'current'));
    assert.strictEqual(fs.readFileSync(path.join(current, 'VERSION'), 'utf8').trim(), '0.1.0');
    assert.ok(fs.lstatSync(current).isSymbolicLink());
    // A second start of the same version changes nothing.
    const linkBefore = fs.readlinkSync(current);
    await deployBundledEngine(bundle(root, '0.1.0'), home);
    assert.strictEqual(fs.readlinkSync(current), linkBefore);
    await deployBundledEngine(bundle(root, '0.2.0'), home);
    assert.match(fs.readFileSync(path.join(current, 'scripts', 'client.ps1'), 'utf8'), /engine 0\.2\.0/);
    assert.deepStrictEqual(fs.readdirSync(path.join(home, 'versions')).sort(), ['0.1.0', '0.2.0']);
    assert.deepStrictEqual(fs.readFileSync(path.join(home, 'history'), 'utf8').trim().split('\n'),
      ['0.1.0', '0.2.0']);
    // An older app (or a newer engine from a beta self-update) never downgrades current.
    await deployBundledEngine(bundle(root, '0.1.0'), home);
    assert.strictEqual(fs.readFileSync(path.join(current, 'VERSION'), 'utf8').trim(), '0.2.0');
    for (const version of ['0.3.0', '0.4.0', '0.5.0']) await deployBundledEngine(bundle(root, version), home);
    assert.deepStrictEqual(fs.readdirSync(path.join(home, 'versions')).sort(), ['0.3.0', '0.4.0', '0.5.0']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a bundle without a valid VERSION is not deployed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium app engine '));
  try {
    fs.mkdirSync(path.join(root, 'empty'));
    assert.strictEqual(await deployBundledEngine(path.join(root, 'empty'), path.join(root, 'home')), null);
    assert.ok(!fs.existsSync(path.join(root, 'home')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
