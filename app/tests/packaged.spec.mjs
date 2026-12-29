// The app as a release has it (release/build_app.py), on both systems: it lays out the engine
// it carries, works with a library and updates itself. It runs in a profile of its own.
import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { OTHER, SHARED, client, linksTo, makeFixture, repo, windows } from './fixture.mjs';
import { feed, read, serve, sha } from './releases.mjs';
import { DEBUGGED, appDir, open, quit, remove, until } from './window.mjs';

const { version } = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const NEWER = '99.0.0';

let fixture;
let program;
let session;
let releases;

/** What an installation consists of, without an installation: one file. */
function unpack(folder) {
  fs.mkdirSync(folder);
  const target = path.join(folder, windows ? 'Skillarium.exe' : 'Skillarium.AppImage');
  fs.copyFileSync(windows ? path.join(appDir, 'build', 'Skillarium.exe') : path.join(appDir, 'dist-app', `Skillarium-${version}.AppImage`), target);
  fs.chmodSync(target, 0o755);
  return target;
}

test.beforeEach(async () => {
  fixture = makeFixture();
  program = unpack(path.join(fixture.root, 'app folder'));
  releases = await serve({});
  Object.assign(fixture.env, releases.env, { SKILLARIUM_HOME: path.join(fixture.root, 'engines'), SKILLARIUM_NO_INSTALL: '1' });
});
test.afterEach(async () => {
  await session?.close();
  session = null;
  releases.stop();
  await remove(fixture.root);
});

const start = async (changes = {}) => { session = await open(program, { ...fixture.env, ...changes }); return session.page; };
const stop = async () => { await session.close(); session = null; };
const updateState = (page) => page.evaluate(() => window.skills.updateState());

/** The state in which the check at the start ends. */
async function checked(page) {
  await expect.poll(async () => (await updateState(page)).state).not.toMatch(/idle|checking|downloading/);
  return updateState(page);
}

test('deploys its engine and keeps a newer one', async () => {
  const about = async () => {
    const page = await start();
    await expect.poll(() => page.evaluate(() => Boolean(document.querySelector('form[aria-label="Подключить библиотеку"]')))).toBe(true);
    const found = await page.evaluate(() => window.skills.about());
    await stop();
    return found;
  };
  const engines = fixture.env.SKILLARIUM_HOME;
  const current = path.join(engines, 'current');
  expect(await about()).toEqual({ app: version, packaged: true, channel: 'stable', engine: { path: current, version } });
  // The client gets out of the app as it was built.
  expect(sha(read(path.join(current, client)))).toBe(sha(read(path.join(repo, client))));
  for (const file of ['client/skills/review-skill-updates/SKILL.md', 'scripts/sync-hidden.vbs', 'install.sh']) {
    expect(fs.existsSync(path.join(current, file)), file).toBe(true);
  }
  if (!windows) expect(fs.statSync(path.join(current, client)).mode & 0o111).toBeTruthy();
  const use = (other) => {
    fs.unlinkSync(current);
    fs.symlinkSync(path.join(engines, 'versions', other), current, 'junction');
  };
  // A beta self-update installed a newer engine: the app leaves it.
  fs.cpSync(fs.realpathSync(current), path.join(engines, 'versions', NEWER), { recursive: true });
  fs.writeFileSync(path.join(engines, 'versions', NEWER, 'VERSION'), `${NEWER}\n`);
  use(NEWER);
  expect((await about()).engine.version).toBe(NEWER);
  // An older engine gives way to the one of the app.
  fs.mkdirSync(path.join(engines, 'versions', '0.1.0'));
  fs.writeFileSync(path.join(engines, 'versions', '0.1.0', 'VERSION'), '0.1.0\n');
  use('0.1.0');
  expect((await about()).engine.version).toBe(version);
});

test('works with a library from the window to the links on disk', async () => {
  const page = await start({ SKILLARIUM_LIBRARY: fixture.library });
  const press = (label) => page.evaluate((name) => {
    const button = [...document.querySelectorAll('button')].find((item) => item.getAttribute('aria-label')?.startsWith(name) && !item.disabled);
    button?.click();
    return Boolean(button);
  }, label);
  const link = path.join(fixture.home, '.claude', 'skills', SHARED);
  expect(linksTo(link, path.join(fixture.library, 'skills', SHARED))).toBe(true);
  await expect.poll(() => press(`Глобальный доступ: ${SHARED}`)).toBe(true);
  await expect.poll(() => fs.existsSync(link)).toBe(false);
  await page.evaluate((folder) => { window.skills.pickFolder = async () => folder; }, fixture.alpha);
  await expect.poll(() => page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent.includes('Добавить проект') && !item.disabled);
    button?.click();
    return Boolean(button);
  })).toBe(true);
  await expect.poll(() => press(`${OTHER} в project alpha: не подключён`)).toBe(true);
  await expect.poll(() => linksTo(path.join(fixture.alpha, '.claude', 'skills', OTHER), path.join(fixture.library, 'skills', OTHER))).toBe(true);
});

test('finds a newer version on the channel of this machine and checks its download', async () => {
  const data = Buffer.alloc(3_000_000, 'installer');
  const { address, answers } = releases;
  answers['/files/app.bin'] = data;
  // Without an answer the reason is shown, and the app goes on.
  expect(await checked(await start())).toMatchObject({ state: 'error', message: expect.stringContaining('404') });
  await stop();
  // The stable channel has only this version, the beta one a newer one.
  answers['/releases/latest/download/feed.json'] = feed(address, version, 'app.bin', data);
  answers['/api/releases'] = [{ tag_name: `v${NEWER}-beta.1`, draft: false }, { tag_name: `v${version}`, draft: false }];
  answers[`/releases/download/v${NEWER}-beta.1/feed.json`] = feed(address, `${NEWER}-beta.1`, 'app.bin', data);
  let page = await start();
  expect(await checked(page)).toMatchObject({ state: 'current', version, checkedAt: expect.stringMatching(/^\d{4}-.*Z$/) });
  // A download that is not what the release names is refused; a check by hand tries again.
  answers['/releases/latest/download/feed.json'] = feed(address, NEWER, 'app.bin', data, '0'.repeat(128));
  expect(await page.evaluate(() => window.skills.checkUpdate())).toMatchObject({ state: 'error', message: expect.stringContaining('Checksum mismatch') });
  answers['/releases/latest/download/feed.json'] = feed(address, NEWER, 'app.bin', data);
  expect(await page.evaluate(() => window.skills.checkUpdate())).toMatchObject({ state: 'ready', version: NEWER, percent: 100, install: false });
  // One more check changes nothing, and SKILLARIUM_NO_INSTALL leaves the program alone.
  expect(await page.evaluate(() => window.skills.checkUpdate())).toMatchObject({ state: 'ready' });
  const before = sha(read(program));
  await page.evaluate(() => window.skills.installUpdate());
  await stop();
  expect(sha(read(program))).toBe(before);

  // Another window is another process: neither takes the download of the other one.
  const downloads = path.join(windows ? fixture.env.LOCALAPPDATA : fixture.env.XDG_CACHE_HOME, 'agent-skills', 'app-update');
  const installers = () => fs.readdirSync(downloads).filter((name) => fs.existsSync(path.join(downloads, name, 'installer', 'app.bin')));
  page = await start();
  expect(await checked(page)).toMatchObject({ state: 'ready' });
  const [first] = installers();
  // WebView2 shares one browser between them, if they start it alike.
  const other = spawn(program, [], { env: { ...fixture.env, ...DEBUGGED }, stdio: 'ignore' });
  await expect.poll(installers).toHaveLength(2);
  expect(installers()).toContain(first);
  if (windows) quit(other.pid, '/F'); else other.kill();
  await stop();

  fs.writeFileSync(path.join(fixture.env.SKILLARIUM_HOME, 'channel'), 'beta\n');
  page = await start();
  expect(await checked(page)).toMatchObject({ state: 'ready', version: `${NEWER}-beta.1` });
  // The downloads of processes that ended are gone.
  expect(installers()).toHaveLength(1);
  await stop();
  page = await start({ SKILLARIUM_NO_UPDATES: '1' });
  expect(await updateState(page)).toMatchObject({ state: 'disabled' });
});

test('Git does not get the libraries of the AppImage', async () => {
  test.skip(windows, 'There is no AppImage on Windows.');
  const seen = path.join(fixture.root, 'seen');
  const folder = path.join(fixture.root, 'bin');
  for (const name of [seen, folder]) fs.mkdirSync(name);
  fs.writeFileSync(path.join(folder, 'git'), `#!/bin/sh\nenv > "${folder}/$$" && mv "${folder}/$$" "${seen}/"\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  // Moved when complete: Git may still be starting while the test reads.
  const page = await start({ SKILLARIUM_LIBRARY: fixture.library, PATH: `${folder}:${process.env.PATH}` });
  expect(await page.evaluate(() => window.skills.status())).toMatchObject({ code: 0 });
  const environments = fs.readdirSync(seen).map((name) => fs.readFileSync(path.join(seen, name), 'utf8'));
  expect(environments.length).toBeGreaterThan(0);
  for (const text of environments) {
    expect(text).toContain(`HOME=${fixture.home}`);
    expect(text.split('\n').filter((line) => /\.mount_|^APPDIR=|^PYTHONHOME=/.test(line))).toEqual([]);
  }
});

test('a newer AppImage takes the place of this one and starts', async () => {
  test.skip(windows, 'The installer of Windows changes the real profile: see upgrade.spec.mjs.');
  // The same app with a byte more: a real one that differs.
  const next = Buffer.concat([read(program), Buffer.from('\n')]);
  releases.answers['/files/Skillarium.AppImage'] = next;
  releases.answers['/releases/latest/download/feed.json'] = feed(releases.address, NEWER, 'Skillarium.AppImage', next);
  const page = await start({ SKILLARIUM_NO_INSTALL: '' });
  expect(await checked(page)).toMatchObject({ state: 'ready', install: true });
  await page.evaluate(() => { void window.skills.installUpdate(); });
  await until(() => { if (sha(read(program)) !== sha(next)) throw new Error('The AppImage is still the old one.'); });
  expect(fs.statSync(program).mode & 0o111).toBeTruthy();
});
