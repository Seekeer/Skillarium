// Rules that need no repository: names, versions, options, archives, exact edits.
import assert from 'node:assert/strict';
import test from 'node:test';
import { hashFiles } from '../src/add.ts';
import { readTar } from '../src/archive.ts';
import { repoIdOf } from '../src/config.ts';
import { parseAddress } from '../src/connect.ts';
import { compareVersions, engineHome } from '../src/engine.ts';
import { reasonOf } from '../src/git.ts';
import { askDotNet, hasProxyScript, parseWindowsProxy } from '../src/http.ts';
import { checkSkillText, checkWindowsPaths, formatOf } from '../src/library.ts';
import { parseOptions, splitLibrary } from '../src/options.ts';
import { readActions, unitQuote } from '../src/schedule.ts';
import { switchPolicy } from '../src/sync.ts';

test('Windows paths follow the rule of the server (tests/test_windows_paths.py)', () => {
  checkWindowsPaths(['SKILL.md', 'scripts/run.ps1', '.gitignore', 'docs/my reference.md', 'docs/Справка.md', 'docs/café.md',
    'docs/COM10.txt', 'docs/auxiliary.txt', `docs/${'a'.repeat(255)}`, '😀'.repeat(127)]);
  const devices = ['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$', 'COM1', 'LPT9', 'COM¹', 'LPT²', 'COM³']
    .flatMap((name) => [name, `${name.toLowerCase()}.txt`, `${name} .txt`, `${name}/run.ps1`]);
  for (const item of [...devices, 'a<b', 'a>b', 'a:b', 'a"b', 'a|b', 'a?b', 'a*b', 'a\\b', 'a\0b', 'a\x1fb', 'trailing.', 'trailing ',
    '.GIT/config', '.GitAttributes', '../outside', '/absolute', 'a//b', 'a'.repeat(256), '😀'.repeat(128)]) {
    assert.throws(() => checkWindowsPaths([item]), /Windows-incompatible/, item);
  }
  for (const pair of [['Helper.py', 'helper.py'], ['Docs/a.md', 'docs/b.md'], ['Readme', 'README/nested.md'], ['Справка/a', 'справка/b'],
    ['café.md', 'CAFÉ.md']]) assert.throws(() => checkWindowsPaths(pair), /Windows path collision/, pair.join());
  checkWindowsPaths(['straße', 'STRASSE']);
});

test('frontmatter of a skill', () => {
  checkSkillText('my-skill', '\uFEFF---\r\nname: "my-skill"\r\ndescription: Text\r\n---\r\n');
  assert.throws(() => checkSkillText('my-skill', 'Text'), /needs frontmatter/);
  assert.throws(() => checkSkillText('my-skill', '---\nname: my-skill\n'), /needs frontmatter/);
  assert.throws(() => checkSkillText('my-skill', '---\nname: other\ndescription: d\n---\n'), /must match the folder/);
  assert.throws(() => checkSkillText('my-skill', '---\nname: my-skill\ndescription:\n---\n'), /needs a description/);
});

test('library format', () => {
  assert.equal(formatOf('{}'), 1);
  assert.equal(formatOf('{"format": null}'), 1);
  assert.equal(formatOf('{"format": 3}'), 3);
  for (const value of ['0', '1.5', '"2"', 'true']) assert.throws(() => formatOf(`{"format": ${value}}`), /Invalid library format/);
});

test('versions follow semantic precedence', () => {
  const order = ['0.9.0', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0', '1.0.1', '1.10.0'];
  assert.deepEqual([...order].reverse().sort(compareVersions), order);
  assert.throws(() => compareVersions('1.0', '1.0.0'), /Invalid version/);
});

test('engine home', () => {
  assert.match(engineHome({ LOCALAPPDATA: 'C:\\L' }, 'win32'), /^C:\\L.Skillarium$/);
  assert.match(engineHome({ XDG_DATA_HOME: '/d' }, 'linux'), /^.d.skillarium$/);
  assert.equal(engineHome({ SKILLARIUM_HOME: '/x', LOCALAPPDATA: 'C:\\L' }, 'win32'), '/x');
});

test('owner and name of a library', () => {
  for (const url of ['https://host/team/skills.git', 'https://host/prefix/team/skills/', 'git@host:team/skills.git', 'C:\\remotes\\team\\skills.git']) {
    assert.equal(repoIdOf(url), 'team/skills', url);
  }
  assert.equal(repoIdOf('skills'), null);
  assert.equal(parseAddress('https://Host/Team/Skills')?.key, 'https://host/team/skills');
  assert.equal(parseAddress('https://host/git/team/skills.git')?.base, 'https://host/git');
  for (const url of ['https://user@host/team/skills', 'ssh://host/team/skills', 'https://host/skills']) assert.equal(parseAddress(url), null, url);
});

test('options of both native clients', () => {
  const named = ['library', 'tokenfile'];
  for (const args of [['--library', 'x', '--token-file=y', '--no-app'], ['-Library', 'x', '-TokenFile', 'y', '-NoApp']]) {
    assert.deepEqual([...parseOptions(args, named, ['noapp']).values], [['library', 'x'], ['tokenfile', 'y'], ['noapp', 'true']]);
  }
  assert.throws(() => parseOptions(['--library'], named), /needs a value/);
  assert.throws(() => parseOptions(['--what'], named), /Unknown option/);
  assert.deepEqual(splitLibrary(['bind', '--library=a b', 'x']), { library: 'a b', rest: ['bind', 'x'] });
  assert.deepEqual(splitLibrary(['-Library', 'x', '-Mode', 'Sync']), { library: 'x', rest: ['-Mode', 'Sync'] });
});

test('the policy switch changes one line and keeps line endings', () => {
  const registry = { version: 2, skills: { a: { source: { kind: 'git' }, auto_update: true }, b: { source: { kind: 'git' }, auto_update: true } } };
  const text = `${JSON.stringify(registry, null, 2)}\n`;
  registry.skills.b.auto_update = false;
  assert.equal(switchPolicy(text, 'b', false), `${JSON.stringify(registry, null, 2)}\n`);
  assert.equal(switchPolicy(text.replaceAll('\n', '\r\n'), 'b', false), `${JSON.stringify(registry, null, 2)}\n`.replaceAll('\n', '\r\n'));
  assert.throws(() => switchPolicy(JSON.stringify(registry), 'b', true), /unexpected layout/);
});

test('hashes of a skill are those of the server', () => {
  // The expected values come from tree_hash and executable_hash of server/skills.py.
  const file = (path: string, text: string, executable = false) => ({ path, executable, data: Buffer.from(text) });
  const files = [file('b.txt', 'B'), file('a/z.sh', 'Z', true), file('a.txt', 'A')];
  assert.equal(hashFiles(files).content, 'dd04fb28879c09843fb181b7cdb4de0a0faa3293c24bd2d5a711ddb4ec429f87');
  assert.deepEqual(hashFiles(files), hashFiles([...files].reverse()));
  assert.equal(hashFiles([file('SKILL.md', '')]).executable, 'ee29ad1d0e8f4747e6f649ba5e5e420176efcbad301b985f9b93640923193910');
});

test('tar entries with long and pax names', () => {
  const header = (name: string, size: number, type: string): Buffer => {
    const block = Buffer.alloc(512);
    block.write(name, 0);
    block.write('0000755\0', 100);
    block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
    block.write(type, 156);
    block.write('ustar\0', 257);
    return block;
  };
  const padded = (text: string): Buffer => Buffer.concat([Buffer.from(text)], Math.ceil(Buffer.byteLength(text) / 512) * 512);
  const long = `${'d'.repeat(150)}/файл.md`;
  const size = Buffer.byteLength(` path=${long}\n`);
  const record = `${size + 3} path=${long}\n`;
  const archive = Buffer.concat([header('x', Buffer.byteLength(record), 'x'), padded(record), header('short', 2, '0'), padded('hi'), Buffer.alloc(1024)]);
  assert.deepEqual([...readTar(archive)].map((entry) => [entry.name, entry.data.toString(), entry.executable]), [[long, 'hi', true]]);
});

test('text for schedules, proxies and messages', () => {
  assert.equal(unitQuote('/a b/"c"\\50%$x'), '"/a b/\\"c\\"\\\\50%%$$x"');
  const [action] = readActions('<Actions><Exec><Command>w.exe</Command><Arguments>&quot;C:\\Папка &amp; x&#34;</Arguments></Exec></Actions>');
  assert.deepEqual(action, { command: 'w.exe', arguments: '"C:\\Папка & x"', folder: '' });
  const settings = (server: string, on = 1) => `    ProxyEnable    REG_DWORD    0x${on}\r\n    ProxyServer    REG_SZ    ${server}\r\n    ProxyOverride    REG_SZ    *.corp;<local>\r\n`;
  assert.deepEqual(parseWindowsProxy(settings('p:8080')),
    { NO_PROXY: 'localhost,127.0.0.1,::1,*.corp', HTTP_PROXY: 'http://p:8080', HTTPS_PROXY: 'http://p:8080' });
  assert.equal(parseWindowsProxy(settings('http=a:1;https=b:2')).HTTPS_PROXY, 'http://b:2');
  assert.deepEqual(parseWindowsProxy(settings('p:8080', 0)), {});
  assert.equal(hasProxyScript('    AutoConfigURL    REG_SZ    http://wpad.corp/proxy.pac\r\n'), true);
  assert.equal(hasProxyScript(settings('p:8080')), false);
  const failed = { code: 128, stdout: Buffer.alloc(0), stderr: Buffer.from('fatal: cannot read https://user:secret@host/x\n\n') };
  assert.equal(reasonOf(failed), 'fatal: cannot read https://host/x');
});

test('a proxy script is asked through .NET; a direct connection has no proxy', { skip: process.platform !== 'win32' }, async () => {
  assert.deepEqual(await askDotNet('http://127.0.0.1:9'), {});
});
