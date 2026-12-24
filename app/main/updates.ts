// App updates from GitHub Releases (electron-updater, latest.yml / latest-linux.yml).
// The app updates itself and, with it, the engine it carries. The beta channel of
// `skillarium self-update --channel beta` also lets the app take pre-releases.
//
// SKILLARIUM_NO_UPDATES turns updates off. SKILLARIUM_NO_INSTALL keeps checking and
// downloading but never runs the installer, neither on quit nor from the window: a build
// under verification (app/scripts/verify-packaged.ps1) must not replace a real installation.
import type { AppUpdater } from 'electron-updater';

const CHECK_EVERY = 4 * 60 * 60 * 1000;

export interface UpdateState {
  state: 'idle' | 'development' | 'disabled' | 'checking' | 'downloading' | 'current' | 'ready' | 'error';
  version?: string;
  percent?: number;
  message?: string;
  checkedAt?: string;
  /** False: the update is downloaded but this build never installs it. */
  install?: boolean;
}

/** The part of electron-updater used here; tests give their own. */
export type Updater = Pick<AppUpdater, 'allowPrerelease' | 'autoDownload' | 'autoInstallOnAppQuit' | 'checkForUpdates' | 'quitAndInstall' | 'on'>;

export interface Updates {
  start(send: (state: UpdateState) => void, channel: 'stable' | 'beta'): void;
  state(): UpdateState;
  check(): Promise<UpdateState>;
  install(): void;
}

interface Surroundings {
  app: { isPackaged: boolean; getVersion(): string };
  loadUpdater: () => Updater;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

/** Electron and electron-updater are passed in, so the state machine runs in plain Node tests. */
export function createUpdates({ app, loadUpdater, env = process.env, now = () => new Date() }: Surroundings): Updates {
  let updater: Updater | null = null;
  let state: UpdateState = { state: app.isPackaged ? 'idle' : 'development' };
  const installs = !env.SKILLARIUM_NO_INSTALL;

  // Scheduled and manual checks alike: a check while a version downloads or waits for a
  // restart would only fetch it again and take the restart away from the window.
  function check(): Promise<UpdateState> {
    if (!updater || ['checking', 'downloading', 'ready'].includes(state.state)) return Promise.resolve(state);
    return updater.checkForUpdates().then(() => state, () => state);
  }

  return {
    start(send, channel) {
      if (!app.isPackaged) return;
      if (env.SKILLARIUM_NO_UPDATES) {
        state = { state: 'disabled' };
        return;
      }
      updater = loadUpdater();
      updater.allowPrerelease = channel === 'beta';
      updater.autoDownload = true;
      updater.autoInstallOnAppQuit = installs;
      const publish = (next: UpdateState): void => {
        state = installs ? next : { ...next, install: false };
        send(state);
      };
      const checked = (): string => now().toISOString();
      updater.on('checking-for-update', () => publish({ ...state, state: 'checking' }));
      updater.on('update-available', (info) => publish({ state: 'downloading', version: info.version, checkedAt: checked() }));
      updater.on('download-progress', (progress) => publish({ ...state, state: 'downloading', percent: Math.floor(progress.percent) }));
      updater.on('update-not-available', () => publish({ state: 'current', version: app.getVersion(), checkedAt: checked() }));
      updater.on('update-downloaded', (info) => publish({ state: 'ready', version: info.version, checkedAt: state.checkedAt || checked() }));
      updater.on('error', (error) => publish({ state: 'error', message: String(error?.message || error).split('\n')[0], checkedAt: checked() }));
      void check();
      setInterval(check, CHECK_EVERY).unref();
    },
    state: () => state,
    check,
    install() {
      if (updater && installs && state.state === 'ready') updater.quitAndInstall(false, true);
    },
  };
}
