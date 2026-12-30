// The published app 0.9.0, made with Electron, becomes this one by itself; this one updates
// itself; it can be uninstalled. Windows: the real installer in the real profile, so only on a
// machine that is thrown away (SKILLARIUM_REAL_INSTALL=1, as in GitHub Actions).
import { test, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeFixture, repo, windows } from './fixture.mjs';
import { feed, read, serve, sha } from './releases.mjs';
import { appDir, endAll, freePort, pageOf, quit, remove, start, until } from './window.mjs';

const OLD = '0.9.0';
const { version } = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const NAME = windows ? `Skillarium-Setup-${version}.exe` : `Skillarium-${version}.AppImage`;
const YML = windows ? 'latest.yml' : 'latest-linux.yml';

test.skip(process.env.SKILLARIUM_REAL_INSTALL !== '1', 'It changes the profile of the user.');

let releases;
let fixture;
let folder;

test.beforeAll(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium upgrade '));
  releases = await serve({});
  // What a release publishes for the old app, from the same program that builds releases.
  const script = `import sys; sys.path.insert(0, 'release'); import build_engine, pathlib
sys.stdout.buffer.write(build_engine.electron_feed(sys.argv[1], pathlib.Path(sys.argv[2])).encode())`;
  const installer = path.join(appDir, 'dist-app', NAME);
  const yml = execFileSync(windows ? 'python' : 'python3', ['-c', script, version, installer], { cwd: repo });
  Object.assign(releases.answers, { [`/old/${YML}`]: yml, [`/old/${NAME}`]: read(installer) });
});
test.afterAll(async () => {
  releases.stop();
  await remove(folder);
});
test.beforeEach(() => { fixture = makeFixture(); });
test.afterEach(() => remove(fixture.root));

async function download(name) {
  const target = path.join(folder, name);
  // GitHub sometimes answers with an error, and a release would have to start again.
  await until(async () => {
    const answer = await fetch(`https://github.com/Seekeer/Skillarium/releases/download/v${OLD}/${name}`, { signal: AbortSignal.timeout(60_000) });
    if (!answer.ok) throw new Error(`${answer.status} ${answer.statusText}: ${answer.url.split('?')[0]}`);
    fs.writeFileSync(target, Buffer.from(await answer.arrayBuffer()), { mode: 0o755 });
  }, 120);
  return target;
}

/** The old app looks for updates here instead of GitHub. */
const redirect = (resources) => fs.writeFileSync(path.join(resources, 'app-update.yml'),
  `provider: generic\nurl: ${releases.address}/old\nupdaterCacheDirName: agent-skills-app-updater\n`);

/** Lets the old app find and download this version, and install it from its window. */
async function updateOldApp(program, args, env) {
  const port = await freePort();
  // The new app starts from this one: with a pipe of ours it would keep the test waiting.
  const old = spawn(program, [...args, `--remote-debugging-port=${port}`], { env, stdio: 'ignore' });
  const gone = new Promise((resolve) => { old.on('exit', resolve); });
  const { browser, page } = await pageOf(port, 'file:');
  expect((await page.evaluate(() => window.skills.about())).app).toBe(OLD);
  await expect.poll(() => page.evaluate(() => window.skills.updateState()), { timeout: 120_000 }).toMatchObject({ state: 'ready', version });
  await page.evaluate(() => { void window.skills.installUpdate(); }).catch(() => {});
  await gone;
  await browser.close();
}

test.describe('Windows', () => {
  test.skip(!windows);
  const local = process.env.LOCALAPPDATA;
  const powershell = (command) => execFileSync('powershell.exe', ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'; ${command}`], { encoding: 'utf8' }).trim();
  const oldFolder = path.join(local ?? '', 'Programs', 'agent-skills-app');
  const program = path.join(local ?? '', 'Programs', 'Skillarium', 'Skillarium.exe');
  const settings = path.join(process.env.APPDATA ?? '', 'Skillarium', 'settings.json');
  /** Process ids of the installed app, without the ones of its window. */
  const running = () => powershell(`(Get-Process Skillarium -ErrorAction SilentlyContinue | Where-Object Path -eq '${program}').Id -join ' '`).split(' ').filter(Boolean);
  const installed = () => powershell("(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object DisplayName -like 'Skillarium*' | ForEach-Object { $_.DisplayName + ' ' + $_.DisplayVersion }) -join '; '");
  const shortcuts = () => powershell(`foreach ($folder in 'Desktop', 'Programs') { $link = Join-Path ([Environment]::GetFolderPath($folder)) 'Skillarium.lnk'; if (Test-Path $link) { (New-Object -ComObject WScript.Shell).CreateShortcut($link).TargetPath } }`).split(/\r?\n/).filter(Boolean);
  const started = () => until(() => {
    const ids = running();
    if (ids.length !== 1) throw new Error(`The new app does not run: ${ids}`);
    return ids[0];
  }, 120);

  // The app lays out its engine before it has a window: a request to close that comes earlier is lost.
  const stopped = () => until(() => {
    const ids = running();
    ids.forEach((id) => quit(id));
    if (ids.length) throw new Error('The app is still running.');
  });
  // An installation brings it back.
  const uninstaller = path.join(path.dirname(program), 'uninstall.exe');
  const reinstalled = () => until(() => fs.accessSync(uninstaller), 120);
  const openInstalled = () => start(program, { ...process.env, ...releases.env }, { stdio: 'ignore' });
  const downloaded = (page) => expect.poll(() => page.evaluate(() => window.skills.updateState())).toMatchObject({ state: 'ready', version: '99.0.0', install: true });

  test('the old app becomes this one, which updates itself and can be removed', async () => {
    // The search of Windows keeps the pictures of apps, also after their icons have changed.
    const pictures = path.join(local, 'Packages', 'Microsoft.Windows.Search_cw5n1h2txyewy', 'LocalState', 'AppIconCache');
    const [own, foreign] = ['io_github_seekeer_skillarium', 'io_github_seekeer_other'].map((name) => ['100', '150'].map((scale) => path.join(pictures, scale, name)));
    for (const file of [...own, ...foreign]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'old');
    }
    execFileSync(await download(`Skillarium-Setup-${OLD}.exe`), ['/S']);
    await until(() => fs.accessSync(path.join(oldFolder, 'resources', 'app-update.yml')));
    redirect(path.join(oldFolder, 'resources'));
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ library: fixture.library }));
    await updateOldApp(path.join(oldFolder, 'Skillarium.exe'), [], process.env);

    // The new app is started by its installer.
    quit(await started());
    await until(() => { if (fs.existsSync(oldFolder)) throw new Error('The old app is still there.'); });
    expect(installed()).toBe(`Skillarium ${version}`);
    expect(shortcuts()).toEqual([program, program]);
    expect([own, foreign].map((files) => files.filter((file) => fs.existsSync(file)).length)).toEqual([0, 2]);
    foreign.forEach((file) => fs.rmSync(file));
    expect(powershell("Test-Path 'HKCU:\\Software\\75c46918-6f2a-57ad-bfb0-fba28b17f238'")).toBe('False');
    await stopped();

    // It keeps the settings of the old one and finds a newer version of itself.
    const installer = read(path.join(appDir, 'dist-app', NAME));
    releases.answers['/files/Setup.exe'] = installer;
    releases.answers['/releases/latest/download/feed.json'] = feed(releases.address, '99.0.0', 'Setup.exe', installer);
    let { browser, page } = await openInstalled();
    expect(await page.evaluate(() => window.skills.library())).toMatchObject({ override: fixture.library, source: 'settings', valid: true });
    expect(await page.evaluate(() => window.skills.about())).toMatchObject({ app: version, packaged: true, engine: { version } });
    await downloaded(page);
    fs.rmSync(uninstaller);
    const before = await started();
    await page.evaluate(() => { void window.skills.installUpdate(); }).catch(() => {});
    await browser.close();
    await until(async () => { if (await started() === before) throw new Error('The app did not restart.'); }, 120);
    await reinstalled();
    expect(installed()).toBe(`Skillarium ${version}`);
    quit(await started());
    await stopped();

    // Closing the window installs a downloaded version as well, without starting the app.
    ({ browser, page } = await openInstalled());
    await downloaded(page);
    fs.rmSync(uninstaller);
    await browser.close();
    quit(await started());
    await reinstalled();
    await until(() => { if (powershell("(Get-Process Setup -ErrorAction SilentlyContinue).Id")) throw new Error('The installer is still running.'); });
    await stopped();

    execFileSync(uninstaller, ['/S']);
    await until(() => { if (fs.existsSync(path.dirname(program))) throw new Error('The app is still there.'); });
    // The uninstaller deletes the folder first, then the shortcuts and the entry in the registry.
    await expect.poll(() => [installed(), shortcuts()], { timeout: 60_000 }).toEqual(['', []]);
    // The folder of the old app is no place for the new one: the old uninstaller empties it.
    execFileSync(path.join(folder, `Skillarium-Setup-${OLD}.exe`), ['/S']);
    await until(() => fs.accessSync(path.join(oldFolder, 'Skillarium.exe')));
    execFileSync(path.join(appDir, 'dist-app', NAME), ['/S', `/D=${oldFolder}`]);
    expect([installed(), fs.existsSync(program), fs.existsSync(oldFolder)]).toEqual([`Skillarium ${version}`, true, false]);
    execFileSync(uninstaller, ['/S']);
    await until(() => { if (fs.existsSync(path.dirname(program))) throw new Error('The app is still there.'); });

    // The engine, which schedules use, and the settings stay.
    expect(fs.readFileSync(path.join(local, 'Skillarium', 'current', 'VERSION'), 'utf8').trim()).toBe(version);
    expect(fs.existsSync(settings)).toBe(true);
  });
});

test.describe('Linux', () => {
  test.skip(windows);

  test('the old AppImage becomes this one', async () => {
    // `skillarium client` installs it under this name. The old app keeps only a name without a version.
    const program = path.join(folder, 'Skillarium.AppImage');
    fs.renameSync(await download(`Skillarium-${OLD}.AppImage`), program);
    // The address of updates is inside: the old app runs unpacked and still replaces its file.
    execFileSync(program, ['--appimage-extract'], { cwd: folder, stdio: 'ignore' });
    const unpacked = path.join(folder, 'squashfs-root');
    redirect(path.join(unpacked, 'resources'));
    await updateOldApp(path.join(unpacked, 'agent-skills-app'), ['--no-sandbox'], { ...fixture.env, APPIMAGE: program });
    // The menu entry leads to this file.
    await until(() => { if (sha(read(program)) !== sha(releases.answers[`/old/${NAME}`])) throw new Error('The AppImage is still the old one.'); });
    expect(fs.statSync(program).mode & 0o111).toBeTruthy();
    const current = path.join(fixture.home, '.local', 'share', 'skillarium', 'current', 'VERSION');
    await until(() => { if (fs.readFileSync(current, 'utf8').trim() !== version) throw new Error('The new app did not start.'); });
    endAll(fixture.home);
  });
});
