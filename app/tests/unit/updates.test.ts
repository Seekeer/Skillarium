// The app's update state machine (main/updates.ts) with a stand-in for electron-updater.
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createUpdates, type Updater, type UpdateState } from '../../main/updates.ts';

class FakeUpdater extends EventEmitter {
  checks = 0;
  installs = 0;
  allowPrerelease = false;
  autoDownload = false;
  autoInstallOnAppQuit = false;
  async checkForUpdates() { this.checks += 1; return null; }
  quitAndInstall() { this.installs += 1; }
}
const asUpdater = (updater: FakeUpdater) => updater as unknown as Updater;

function start(env: NodeJS.ProcessEnv = {}) {
  const updater = new FakeUpdater();
  const sent: UpdateState[] = [];
  const app = { isPackaged: true, getVersion: () => '0.1.1' };
  const updates = createUpdates({ app, loadUpdater: () => asUpdater(updater), env, now: () => new Date('2026-11-07T10:00:00Z') });
  updates.start((state) => sent.push(state), 'stable');
  return { updates, updater, sent };
}

test('a downloaded update installs on quit and from the window', async () => {
  const { updates, updater } = start();
  assert.strictEqual(updater.autoInstallOnAppQuit, true);
  updater.emit('update-available', { version: '0.1.2' });
  updater.emit('download-progress', { percent: 42.7 });
  assert.deepStrictEqual(updates.state(),
    { state: 'downloading', version: '0.1.2', percent: 42, checkedAt: '2026-11-07T10:00:00.000Z' });
  updater.emit('update-downloaded', { version: '0.1.2' });
  updates.install();
  assert.strictEqual(updater.installs, 1);
});

test('SKILLARIUM_NO_INSTALL downloads but never installs, on quit or from the window', async () => {
  const { updates, updater, sent } = start({ SKILLARIUM_NO_INSTALL: '1' });
  assert.strictEqual(updater.autoInstallOnAppQuit, false);
  updater.emit('update-available', { version: '0.1.2' });
  updater.emit('update-downloaded', { version: '0.1.2' });
  assert.strictEqual(updates.state().state, 'ready');
  assert.strictEqual(updates.state().install, false);
  assert.ok(sent.every((state) => state.install === false));
  updates.install();
  assert.strictEqual(updater.installs, 0);
});

test('no check runs while a version downloads or waits for a restart', async () => {
  const { updates, updater } = start();
  assert.strictEqual(updater.checks, 1);
  updater.emit('update-not-available');
  await updates.check();
  assert.strictEqual(updater.checks, 2);
  for (const event of ['update-available', 'update-downloaded']) {
    updater.emit(event, { version: '0.1.2' });
    await updates.check();
    assert.strictEqual(updater.checks, 2, event);
  }
  assert.strictEqual(updates.state().state, 'ready');
});

test('updates can be switched off, and a development run has none', async () => {
  const app = (isPackaged: boolean) => ({ isPackaged, getVersion: () => '0.1.1' });
  const off = createUpdates({ app: app(true), loadUpdater: () => assert.fail('loaded'), env: { SKILLARIUM_NO_UPDATES: '1' } });
  off.start(() => {}, 'stable');
  assert.strictEqual(off.state().state, 'disabled');
  const development = createUpdates({ app: app(false), loadUpdater: () => assert.fail('loaded'), env: {} });
  development.start(() => {}, 'stable');
  assert.strictEqual(development.state().state, 'development');
  assert.deepStrictEqual(await development.check(), { state: 'development' });
});
