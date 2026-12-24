// The packaged app lays the engine it carries out as versions/<version> + current.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deployBundledEngine as deploy, versionOf } from '../src/engine.ts';
import { tryLock, useLockHelper } from '../src/locks.ts';
import { Collected } from '../src/system.ts';

useLockHelper(fileURLToPath(new URL('../dist/flock', import.meta.url)));
const deployBundledEngine = (bundled: string, home: string, mayDownload = false): Promise<boolean> => deploy(new Collected(), bundled, home, mayDownload);

/** node: the Node.js version the engine is pinned to; engines before 1.0 have none. */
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
    const next = bundle(root, '0.3.0', process.version.slice(1));
    assert.strictEqual(await deployBundledEngine(next, home), false);
    assert.strictEqual(versionOf(current), '0.2.3');
    assert.strictEqual(versionOf(path.join(home, 'versions', '0.3.0')), '0.3.0');
    // Another update is running: nothing changes under it.
    const lock = tryLock(path.join(home, '.lock'))!;
    await assert.rejects(deployBundledEngine(next, home), /Another Skillarium update/);
    lock.release();
    // A Node.js that does not start, or is another one, is none.
    const program = path.join(home, 'runtime', `node-${process.version}`, process.platform === 'win32' ? 'node.exe' : 'node');
    fs.mkdirSync(path.dirname(program), { recursive: true });
    fs.writeFileSync(program, 'This is not a program.', { mode: 0o755 });
    assert.strictEqual(await deployBundledEngine(next, home), false);
    assert.strictEqual(versionOf(current), '0.2.3');
    // The right one arrived: the same call makes the engine current.
    fs.copyFileSync(process.execPath, program);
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

test('the app brings Node.js itself, over several starts, and then switches', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium app engine '));
  const saved = { ...process.env };
  const windows = process.platform === 'win32';
  const suffix = windows ? 'win-x64.zip' : `linux-${process.arch}.tar.gz`;
  const name = `node-${process.version}-${suffix.replace(/\.(zip|tar\.gz)$/, '')}`;
  const file = `node-${process.version}-${suffix}`;
  // This Node.js, packed like the archives of nodejs.org.
  const program = path.join(root, name, windows ? 'node.exe' : 'bin/node');
  fs.mkdirSync(path.dirname(program), { recursive: true });
  fs.copyFileSync(process.execPath, program);
  fs.writeFileSync(path.join(root, name, 'LICENSE'), 'License');
  execFileSync(windows ? path.join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar',
    windows ? ['-acf', file, name] : ['-I', 'gzip -1', '-cf', file, name], { cwd: root });
  const archive = fs.readFileSync(path.join(root, file));
  const starts: number[] = [];
  const server = http.createServer((request, response) => {
    const first = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? '')?.[1] ?? 0);
    if (request.url !== `/releases/download/v0.3.0/${file}`) return void response.writeHead(404).end();
    starts.push(first);
    response.writeHead(first ? 206 : 200, { 'Content-Length': archive.length - first });
    if (first) return void response.end(archive.subarray(first));
    // The computer is switched off halfway.
    response.write(archive.subarray(0, archive.length >> 1), () => setTimeout(() => response.destroy(), 200));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(process.env, { SKILLARIUM_RELEASES: `${base}/releases`, SKILLARIUM_NODE_DIST: `${base}/dist`, NO_PROXY: '127.0.0.1' });
  delete process.env.SKILLARIUM_NODE;
  try {
    const home = path.join(root, 'home');
    const current = path.join(home, 'current');
    await deployBundledEngine(bundle(root, '0.2.3'), home);
    const next = bundle(root, '0.3.0', process.version.slice(1));
    fs.writeFileSync(path.join(next, 'client', 'runtime.txt'),
      `node ${process.version.slice(1)}\n${suffix} ${crypto.createHash('sha256').update(archive).digest('hex')}\n`);
    // The place of the download cannot be written: a refusal like any other, not the end of the app.
    const blocked = path.join(home, 'runtime', `${file}.part`);
    fs.mkdirSync(blocked, { recursive: true });
    await assert.rejects(deployBundledEngine(next, home, true), /cannot be downloaded \(Cannot write .*\.part: E/);
    assert.strictEqual(versionOf(current), '0.2.3');
    fs.rmdirSync(blocked);
    starts.length = 0;
    await assert.rejects(deployBundledEngine(next, home, true), /Skillarium 0\.3\.0 needs Node\.js .* cannot be downloaded/);
    assert.strictEqual(versionOf(current), '0.2.3');
    const part = fs.statSync(path.join(home, 'runtime', `${file}.part`)).size;
    assert.ok(part > 0);
    assert.strictEqual(await deployBundledEngine(next, home, true), true);
    assert.strictEqual(versionOf(current), '0.3.0');
    assert.deepStrictEqual(starts, [0, part]);
    assert.deepStrictEqual(fs.readdirSync(path.join(home, 'runtime')), [`node-${process.version}`]);
  } finally {
    server.closeAllConnections();
    server.close();
    for (const key of ['SKILLARIUM_RELEASES', 'SKILLARIUM_NODE_DIST', 'NO_PROXY', 'SKILLARIUM_NODE']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
