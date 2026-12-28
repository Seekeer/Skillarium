// Calls of the client program (main/client.ts): the one that is built, on an empty profile.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { callClient, clientProgram } from '../../main/client.ts';
import type { StatusReport } from '../../shared/client.ts';

const repository = fileURLToPath(new URL('../../..', import.meta.url));

test('an answer has the exit code, the JSON and the messages of the command', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium-client-'));
  const names = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'];
  const saved = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    fs.rmSync(home, { recursive: true, force: true });
  });
  for (const name of names) process.env[name] = home;
  const folder = path.join(home, process.platform === 'win32' ? 'Skillarium' : 'skillarium');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'config.json'), '{"libraries": []}');
  const status = await callClient<StatusReport>(repository, ['projects', 'status']);
  assert.deepStrictEqual([status.code, status.json?.libraries, status.messages], [0, [], []]);
  const refused = await callClient(repository, ['projects', '--library', 'нет такой', 'bind', '/project', 'skill']);
  assert.deepStrictEqual(refused, { code: 1, json: null, messages: ['ERROR: Not a skill library: нет такой'] });
  // Standard input takes the token; the address is checked before it is used.
  const connect = await callClient(repository, ['legacy-client', '--from-app', '--library', 'https://host', '--token-file', '-'], { input: 'secret' });
  assert.deepStrictEqual([connect.code, connect.messages.length], [1, 1]);
  assert.match(connect.messages[0]!, /^ERROR: Expected the library as https/);
});

test('a client that is missing or is no program is an answer, not a crash', async (t) => {
  const engine = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium-client-'));
  t.after(() => fs.rmSync(engine, { recursive: true, force: true }));
  for (const content of [null, 'This is not a program.']) {
    if (content) {
      fs.mkdirSync(path.dirname(clientProgram(engine)), { recursive: true });
      fs.writeFileSync(clientProgram(engine), content, { mode: 0o755 });
    }
    const answer = await callClient(engine, ['status']);
    assert.strictEqual(answer.code, 1);
    assert.match(answer.messages[0]!, /^Клиент Skillarium /);
  }
});
