// Which release the app offers itself: main/updates.ts with the real electron-updater against
// the answers of GitHub. A pre-release must never reach the stable channel.
import assert from 'node:assert';
import test from 'node:test';
import { NsisUpdater } from 'electron-updater';
import { createUpdates, type Updater } from '../../main/updates.ts';

const REPOSITORY = '/Seekeer/Skillarium/releases';
const OLD = ['0.9.0', '0.2.3'];

/** releases: versions, the newest first. Every release carries latest*.yml, a pre-release as well: electron-builder names it so for GitHub. */
function github(releases: string[]) {
  const answer = (path: string): string | null => {
    if (path === `${REPOSITORY}.atom`) {
      const entries = releases.map((version) => `<entry><link href="https://github.com${REPOSITORY}/tag/v${version}"/><title>v${version}</title><content>-</content></entry>`);
      return `<?xml version="1.0"?><feed>${entries.join('')}</feed>`;
    }
    // GitHub: "the most recent non-prerelease, non-draft release".
    if (path === `${REPOSITORY}/latest`) return JSON.stringify({ tag_name: `v${releases.find((version) => !version.includes('-'))}` });
    const [, version] = /\/download\/v([^/]+)\/latest(?:-linux|-mac)?\.yml$/.exec(path) ?? [];
    return version && releases.includes(version)
      ? `version: ${version}\nfiles:\n  - url: Skillarium-Setup-${version}.exe\n    sha512: none\n    size: 1\npath: Skillarium-Setup-${version}.exe\nsha512: none\n` : null;
  };
  return {
    async request(options: { path: string }) {
      const text = answer(options.path);
      if (text === null) throw new Error(`404 ${options.path}`);
      return text;
    },
  };
}

/** What the app of this version finds on its channel; null: it stays as it is. */
async function offered(version: string, channel: 'stable' | 'beta', releases: string[]): Promise<string | null> {
  const app = {
    version, name: 'Skillarium', isPackaged: true, appUpdateConfigPath: '', userDataPath: '', baseCachePath: '',
    getVersion: () => version, whenReady: async () => {}, relaunch: () => {}, quit: () => {}, onQuit: () => {},
  };
  const updater = new NsisUpdater(null, app);
  updater.logger = null;
  Object.assign(updater, { httpExecutor: github(releases), stagingUserIdPromise: { value: Promise.resolve('') }, downloadUpdate: async () => [] });
  updater.setFeedURL({ provider: 'github', owner: 'Seekeer', repo: 'Skillarium' });
  const updates = createUpdates({ app, loadUpdater: () => updater as Updater, env: {} });
  const found = new Promise<string | null>((resolve, reject) => {
    updates.start((state) => {
      if (state.state === 'downloading') resolve(state.version!);
      if (state.state === 'current') resolve(null);
      if (state.state === 'error') reject(new Error(state.message));
    }, channel);
  });
  return found;
}

test('the stable channel never gets a pre-release', async () => {
  const releases = ['1.0.0-beta.2', '1.0.0-beta.1', ...OLD];
  assert.strictEqual(await offered('0.2.3', 'stable', releases), '0.9.0');
  assert.strictEqual(await offered('0.9.0', 'stable', releases), null);
  // Installed by hand: it waits for the release and does not go back to 0.9.0.
  assert.strictEqual(await offered('1.0.0-beta.1', 'stable', releases), null);
});

test('the beta channel gets the newest pre-release', async () => {
  const releases = ['1.0.0-beta.2', '1.0.0-beta.1', ...OLD];
  assert.strictEqual(await offered('0.9.0', 'beta', releases), '1.0.0-beta.2');
  assert.strictEqual(await offered('1.0.0-beta.1', 'beta', releases), '1.0.0-beta.2');
  assert.strictEqual(await offered('1.0.0-beta.2', 'beta', releases), null);
  // A correction of the old version after it is no step back.
  assert.strictEqual(await offered('1.0.0-beta.2', 'beta', ['0.9.1', ...releases]), null);
});

test('a pre-release becomes the release on both channels', async () => {
  const releases = ['1.0.0', '1.0.0-beta.2', '1.0.0-beta.1', ...OLD];
  for (const channel of ['stable', 'beta'] as const) {
    for (const version of ['0.9.0', '1.0.0-beta.1', '1.0.0-beta.2']) assert.strictEqual(await offered(version, channel, releases), '1.0.0', `${version} ${channel}`);
    assert.strictEqual(await offered('1.0.0', channel, releases), null, channel);
  }
});
