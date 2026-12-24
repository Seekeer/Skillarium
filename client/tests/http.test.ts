// Downloads into a file: what goes wrong reaches the caller, whichever side it is on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NetworkFailure, TooLarge, continueDownload, request } from '../src/http.ts';
import { Failure } from '../src/system.ts';

const CONTENT = Buffer.from('0123456789'.repeat(50_000));

/** action gets the address of a server that continues files and counts what is asked of it. */
async function serve(action: (base: string, folder: string, asked: string[]) => Promise<void>): Promise<void> {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium http '));
  const asked: string[] = [];
  const server = http.createServer((message, response) => {
    asked.push(message.url!);
    const first = Number(/^bytes=(\d+)-$/.exec(message.headers.range ?? '')?.[1] ?? 0);
    if (message.url === '/none') return void response.writeHead(404).end('nothing');
    response.writeHead(first ? 206 : 200, { 'Content-Length': CONTENT.length - first });
    if (message.url !== '/cut') return void response.end(CONTENT.subarray(first));
    response.write(CONTENT.subarray(first, first + 100_000), () => setTimeout(() => response.destroy(), 50));
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const saved = process.env.NO_PROXY;
  process.env.NO_PROXY = '127.0.0.1';
  try {
    await action(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, folder, asked);
  } finally {
    if (saved === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = saved;
    server.closeAllConnections();
    server.close();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

const isLocal = (error: unknown): boolean => error instanceof Failure && !(error instanceof NetworkFailure) && /^Cannot write /.test(error.message);

test('a download goes on where it was cut, at the next address', () => serve(async (base, folder) => {
  const file = path.join(folder, 'archive.part');
  await assert.rejects(continueDownload([`${base}/cut`], file), NetworkFailure);
  const size = fs.statSync(file).size;
  assert.ok(size > 0 && size < CONTENT.length);
  await continueDownload([`${base}/none`, `${base}/whole`], file);
  assert.ok(fs.readFileSync(file).equals(CONTENT));
}));

test('a file that cannot be opened rejects the download, without asking other addresses', () => serve(async (base, folder, asked) => {
  // A folder in its place: also the administrator of a CI machine cannot open that.
  await assert.rejects(continueDownload([`${base}/whole`, `${base}/other`], folder), isLocal);
  assert.deepEqual(asked, ['/whole']);
  const file = path.join(folder, 'archive.part');
  fs.writeFileSync(file, CONTENT.subarray(0, 10));
  fs.chmodSync(file, 0o444);
  if (process.getuid?.() !== 0) await assert.rejects(continueDownload([`${base}/whole`], file), isLocal);
  assert.equal(fs.statSync(file).size, 10);
  fs.chmodSync(file, 0o666);
}));

test('a disk that fills up rejects the download and closes the file', (context) => serve(async (base, folder) => {
  const file = path.join(folder, 'archive.part');
  const write = fs.writeFileSync;
  const close = context.mock.method(fs, 'closeSync');
  let written = 0;
  const full = context.mock.method(fs, 'writeFileSync', (target: fs.PathOrFileDescriptor, data: Buffer) => {
    if (written) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    written = data.length;
    write(target, data);
  });
  await assert.rejects(continueDownload([`${base}/whole`, `${base}/other`], file), (error) => isLocal(error) && /ENOSPC/.test(String(error)));
  assert.equal(close.mock.callCount(), 1);
  full.mock.restore();
  // What was written stays and is continued once there is space.
  assert.equal(fs.statSync(file).size, written);
  await continueDownload([`${base}/whole`], file);
  assert.ok(fs.readFileSync(file).equals(CONTENT));
}));

test('an answer that is too large is not read to its end', () => serve(async (base) => {
  await assert.rejects(request({ url: `${base}/whole`, limit: 1000 }), TooLarge);
  assert.equal((await request({ url: `${base}/none`, limit: 1000 })).body.toString(), 'nothing');
}));
