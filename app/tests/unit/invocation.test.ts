// Who may start a skill, read from its SKILL.md frontmatter (main/invocation.ts).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { StatusReport } from '../../../client/src/index.ts';
import { invocationOf, withInvocation } from '../../main/invocation.ts';

test('reads the invocation flags of the frontmatter', () => {
  assert.strictEqual(invocationOf('---\nname: a\ndescription: Test\n---\nBody\n'), 'auto');
  assert.strictEqual(invocationOf('---\nname: a\ndisable-model-invocation: true\n---\n'), 'manual');
  assert.strictEqual(invocationOf('﻿---\r\nname: a\r\ndisable-model-invocation: "True"\r\n---\r\n'), 'manual');
  assert.strictEqual(invocationOf('---\nname: a\ndisable-model-invocation: false\n---\n'), 'auto');
  assert.strictEqual(invocationOf('---\nname: a\nuser-invocable: false\n---\n'), 'model');
  // Only the leading block counts, and only top-level keys.
  assert.strictEqual(invocationOf('# Title\n---\ndisable-model-invocation: true\n---\n'), 'auto');
  assert.strictEqual(invocationOf('---\nmetadata:\n  disable-model-invocation: true\n---\n'), 'auto');
  assert.strictEqual(invocationOf('---\nname: a\n---\ndisable-model-invocation: true\n'), 'auto');
});

test('adds the invocation of every library skill to the status', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium-invocation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (library: string, name: string, text: string) => {
    fs.mkdirSync(path.join(root, library, 'skills', name), { recursive: true });
    fs.writeFileSync(path.join(root, library, 'skills', name, 'SKILL.md'), text);
  };
  write('team', 'auto-skill', '---\nname: auto-skill\ndescription: Test\n---\n');
  write('team', 'manual-skill', '---\nname: manual-skill\ndisable-model-invocation: true\n---\n');
  write('personal', 'manual-skill', '---\nname: manual-skill\ndescription: Own copy\n---\n');
  const status = {
    libraries: [{ name: 'team', path: path.join(root, 'team') }, { name: 'personal', path: path.join(root, 'personal') }],
    skills: [
      { name: 'auto-skill', library: 'team' },
      { name: 'manual-skill', library: 'team' },
      { name: 'manual-skill', library: 'personal' },
      { name: 'gone', library: 'team' },
      { name: 'auto-skill', library: 'unknown' },
      { name: '../team', library: 'team' },
    ],
    projects: [],
  } as unknown as StatusReport;
  const result = withInvocation(status);
  assert.deepStrictEqual(result.skills.map((skill) => skill.invocation), ['auto', 'manual', 'auto', null, null, null]);
  assert.strictEqual(result.projects, status.projects);
});
