// The packaged app lays the engine it carries out as versions/<version> + current.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deployBundledEngine as deploy, versionOf } from '../src/engine.ts';
import { tryLock, useLockHelper } from '../src/locks.ts';
import { Collected } from '../src/system.ts';

useLockHelper(fileURLToPath(new URL('../dist/flock', import.meta.url)));
const deployBundledEngine = (bundled: string, home: string, mayDownload = false): Promise<boolean> => deploy(new Collected(), bundled, home, mayDownload);

/** node: the Node.js version the engine is pinned to; engines of 0.2.x have none. */
function bundle(root: string, version: string, node = ''): string {
  const folder = path.join(root, `bundle-${version}`);
  fs.mkdirSync(path.join(folder, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'VERSION'), `${version}\n`);
  fs.writeFileSync(path.join(folder, 'scripts', 'client.ps1'), `# engine ${version}\n`);
  if (node) {
    fs.mkdirSync(path.join(folder, 'client'));
    fs.writeFileSync(path.join(folder, 'client', 'runtime.txt'), `node ${node}\nwin-x64.zip ${'0'.repeat(64)}\nlinux-x64.tar.gz ${'0'.repeat(64)}\n`);
  }
  return folder;
}

test('the bundled engine becomes current and follows app updates', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium app engine '));
  try {
    const home = path.join(root, 'home');
    const current = path.join(home, 'current');
    assert.strictEqual(await deployBundledEngine(bundle(root, '0.1.0'), home), true);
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
    await assert.rejects(deployBundledEngine(path.join(root, 'empty'), path.join(root, 'home')), /No engine/);
    assert.ok(!fs.existsSync(path.join(root, 'home')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an engine without its Node.js waits in versions while an older one can work', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium app engine '));
  const saved = process.env.SKILLARIUM_NODE;
  delete process.env.SKILLARIUM_NODE;
  try {
    const home = path.join(root, 'home');
    const current = path.join(home, 'current');
    await deployBundledEngine(bundle(root, '0.2.3'), home);
    const next = bundle(root, '0.3.0', '99.0.0');
    assert.strictEqual(await deployBundledEngine(next, home), false);
    assert.strictEqual(versionOf(current), '0.2.3');
    assert.strictEqual(versionOf(path.join(home, 'versions', '0.3.0')), '0.3.0');
    // Another update is running: nothing changes under it.
    const lock = tryLock(path.join(home, '.lock'))!;
    await assert.rejects(deployBundledEngine(next, home), /Another Skillarium update/);
    lock.release();
    // Node.js arrived: the same call makes the engine current.
    const folder = path.join(home, 'runtime', 'node-v99.0.0');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, process.platform === 'win32' ? 'node.exe' : 'node'), '');
    assert.strictEqual(await deployBundledEngine(next, home), true);
    assert.strictEqual(versionOf(current), '0.3.0');
    // Nothing is installed yet: there is nothing to keep working, so the engine is current at once.
    const fresh = path.join(root, 'fresh');
    assert.strictEqual(await deployBundledEngine(next, fresh), false);
    assert.strictEqual(versionOf(path.join(fresh, 'current')), '0.3.0');
  } finally {
    if (saved !== undefined) process.env.SKILLARIUM_NODE = saved;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
