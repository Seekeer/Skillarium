// What only a packaged app does: it lays out the engine it carries and starts the updater.
// It runs in a profile of its own and never installs an update (SKILLARIUM_NO_INSTALL).
import { test, expect, _electron as electron } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform === 'win32';
const { version } = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const program = windows ? path.join(appDir, 'dist-app', 'win-unpacked', 'Skillarium.exe')
  : path.join(appDir, 'dist-app', 'linux-unpacked', 'agent-skills-app');

test('deploys its engine, keeps a newer one and checks for updates', async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium packaged ')));
  const home = path.join(root, 'user home');
  const engines = path.join(root, 'engines');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    SKILLARIUM_HOME: engines,
    SKILLARIUM_NO_INSTALL: '1',
    // The runtime of schedules is there: nothing is downloaded for them.
    SKILLARIUM_NODE: process.execPath,
    // On Linux the updater works only inside an AppImage, which names itself like this.
    ...(windows ? {} : { APPIMAGE: path.join(root, 'Skillarium.AppImage') }),
  };
  for (const folder of [env.APPDATA, env.LOCALAPPDATA, env.XDG_CONFIG_HOME]) fs.mkdirSync(folder, { recursive: true });
  const about = async (changes = {}) => {
    const app = await electron.launch({
      executablePath: program, args: [`--user-data-dir=${path.join(home, 'electron')}`, ...(windows ? [] : ['--no-sandbox'])], env: { ...env, ...changes },
    });
    try {
      const page = await app.firstWindow();
      await expect(page.getByRole('form', { name: 'Подключить библиотеку' })).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.skills.updateState())).not.toMatchObject({ state: 'idle' });
      return await page.evaluate(() => window.skills.about());
    } finally { await app.close(); }
  };
  try {
    const current = path.join(engines, 'current');
    expect(await about()).toMatchObject({ app: version, packaged: true, engine: { path: current, version } });
    expect(fs.readFileSync(path.join(current, 'VERSION'), 'utf8').trim()).toBe(version);
    for (const file of ['client/dist/skillarium.cjs', 'client/skills/review-skill-updates/SKILL.md', 'scripts/sync-hidden.vbs', 'install.sh']) {
      expect(fs.existsSync(path.join(current, file)), file).toBe(true);
    }
    if (!windows) expect(fs.statSync(path.join(current, 'client', 'dist', 'flock')).mode & 0o111).toBeTruthy();
    // A beta self-update installed a newer engine: the app leaves it.
    fs.cpSync(fs.realpathSync(current), path.join(engines, 'versions', '99.0.0'), { recursive: true });
    fs.writeFileSync(path.join(engines, 'versions', '99.0.0', 'VERSION'), '99.0.0\n');
    fs.unlinkSync(current);
    fs.symlinkSync(path.join(engines, 'versions', '99.0.0'), current, 'junction');
    expect((await about()).engine.version).toBe('99.0.0');
    // An older engine stays current until the Node.js of the app's engine is there.
    fs.mkdirSync(path.join(engines, 'versions', '0.1.0'));
    fs.writeFileSync(path.join(engines, 'versions', '0.1.0', 'VERSION'), '0.1.0\n');
    fs.unlinkSync(current);
    fs.symlinkSync(path.join(engines, 'versions', '0.1.0'), current, 'junction');
    const nowhere = 'http://127.0.0.1:9';
    expect((await about({ SKILLARIUM_NODE: '', SKILLARIUM_RELEASES: nowhere, SKILLARIUM_NODE_DIST: nowhere })).engine.version).toBe('0.1.0');
    expect((await about()).engine.version).toBe(version);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
