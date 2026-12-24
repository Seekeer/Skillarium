// Electron shell of the local app. The client itself (../client/src) runs in this process:
// every change of files and Git is one of its commands.
import { app, BrowserWindow, dialog, ipcMain, session } from 'electron';
import { autoUpdater } from 'electron-updater';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Terminal, callConnect, callProjects, channelOf, deployBundledEngine, engineHome, isLibrary, useLockHelper, useSystemProxy, versionOf,
  type Answer, type ConflictReport, type ConflictResolution, type StatusReport,
} from '../../client/src/index.ts';
import type { About, ConnectRequest, Selection, Status, UpdateState } from '../shared/api.ts';
import { withInvocation } from './invocation.ts';
import { connectedLibraries, locate } from './libraries.ts';
import { createUpdates } from './updates.ts';

const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// A project entry: "name", or "owner/repo:name" for the copy of one library.
const ENTRY = /^(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+:)?[a-z0-9]+(-[a-z0-9]+)*$/;
const LIBRARY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

// The folder schedules and links go through. A development checkout runs the repository's
// own engine; the packaged app has an installed one, which may still be the older one.
const repositoryRoot = path.dirname(app.getAppPath());
let engine = repositoryRoot;
let window: BrowserWindow | null = null;
const updates = createUpdates({ app, loadUpdater: () => autoUpdater });

// --- Which library --------------------------------------------------------------------------

const settingsFile = (): string => path.join(app.getPath('userData'), 'settings.json');

function readSettings(): { library?: string } {
  try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) as { library?: string }; } catch { return {}; }
}

function saveLibrary(library: string | undefined): void {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  // An undefined value leaves no key in the file.
  fs.writeFileSync(settingsFile(), JSON.stringify({ ...readSettings(), library }, null, 2));
}

// A folder chosen for this app overrides the connected libraries, like --library:
// the environment, the app's own choice, a development checkout that is itself a library.
function override(): { path: string; source: Selection['source'] } {
  const environment = process.env.SKILLARIUM_LIBRARY || process.env.AGENT_SKILLS_LIBRARY;
  if (environment) return { path: environment, source: 'environment' };
  const { library } = readSettings();
  if (library) return { path: library, source: 'settings' };
  if (!app.isPackaged && isLibrary(repositoryRoot)) return { path: repositoryRoot, source: 'development' };
  return { path: '', source: '' };
}

// The client starts from the override or the first reachable connected library; its status
// covers every connected library, so no single library is required beyond that.
function selection(): Selection {
  const chosen = override();
  const found = locate({ override: chosen.path, libraries: connectedLibraries() });
  return { ...found, source: chosen.source, valid: found.base !== null };
}

// --- Checks of what the window sends -----------------------------------------------------------

function text(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Invalid argument');
  return value;
}

function skill(value: unknown): string {
  if (typeof value !== 'string' || !SKILL_NAME.test(value)) throw new Error('Invalid skill name');
  return value;
}

function entry(value: unknown): string {
  if (typeof value !== 'string' || !ENTRY.test(value)) throw new Error('Invalid skill entry');
  return value;
}

// A connected library's name as status reports it: a folder name may contain spaces.
function libraryName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('-') || /[\r\n\\/:]/.test(value)) {
    throw new Error('Invalid library name');
  }
  return value;
}

// One library's folder, as status reports it, for commands that work on one library.
function libraryPath(value: unknown): string {
  if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('Invalid library folder');
  return value;
}

function resolution(request: Partial<ConflictResolution> | null | undefined): ConflictResolution {
  const id = (value: unknown): boolean => value === null || (typeof value === 'string' && OBJECT_ID.test(value));
  const files = request?.files;
  const valid = typeof request?.upstream === 'string' && OBJECT_ID.test(request.upstream) && Array.isArray(files) && files.length > 0
    && files.every((file) => typeof file.path === 'string' && file.path.startsWith('skills/')
      && ['mine', 'library', 'edited'].includes(file.take) && id(file.mine) && id(file.library)
      && (file.take !== 'edited' || typeof file.text === 'string'));
  if (!valid) throw new Error('Invalid resolution');
  return {
    upstream: request.upstream!,
    files: files.map(({ path: name, take, mine, library, text: body }) => ({ path: name, take, mine, library, text: body })),
  };
}

// --- Calls of the client ---------------------------------------------------------------------------

function runIn<T>(library: string | null, args: string[], choices?: ConflictResolution): Promise<Answer<T>> {
  const { base, source } = selection();
  if (!base) return Promise.resolve({ code: 1, json: null, messages: ['Библиотека скиллов не подключена.'] });
  // Connected libraries need no argument: an explicit one would bring back a library that a
  // disconnect running at the same time removes. Only an override has to be passed on.
  return callProjects<T>(library ?? (source ? base : ''), args, choices);
}
const run = <T>(...args: string[]): Promise<Answer<T>> => runIn<T>(null, args);

async function pickFolder(title: string, ...properties: ('openDirectory' | 'createDirectory')[]): Promise<string | null> {
  const options = { title, properties };
  const picked = await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options));
  return picked.canceled ? null : picked.filePaths[0] ?? null;
}

ipcMain.handle('library', () => selection());
ipcMain.handle('choose-library', async () => {
  const folder = await pickFolder('Папка библиотеки скиллов', 'openDirectory');
  if (folder === null) return null;
  const valid = isLibrary(folder);
  if (valid) saveLibrary(folder);
  return { path: folder, valid };
});
// Back to the connected libraries of the Skillarium configuration.
ipcMain.handle('reset-library', () => {
  saveLibrary(undefined);
  return selection();
});
ipcMain.handle('default-folder', () => path.join(os.homedir(), 'Skillarium', 'library'));
ipcMain.handle('choose-folder', () => pickFolder('Куда положить библиотеку', 'openDirectory', 'createDirectory'));
// The same steps as `skillarium client`, without downloading the app again: the first
// library, or one more added to the end of the connected ones.
ipcMain.handle('connect', async (_event, request: Partial<ConnectRequest> | undefined) => {
  const url = String(request?.url || '').trim();
  const token = String(request?.token || '').trim();
  const folder = String(request?.folder || '').trim();
  const name = String(request?.name || '').trim();
  const problems = [];
  if (!/^https?:\/\/[^\s@/]+\/[^\s@]+\/[^\s@]+$/.test(url)) problems.push('Адрес библиотеки — ссылка вида https://сервер/владелец/репозиторий.git, без пробелов.');
  if (!token || /\s/.test(token)) problems.push('Токен — одна строка без пробелов.');
  if (folder && !path.isAbsolute(folder)) problems.push(`Папка должна быть полным путём, например ${path.join(os.homedir(), 'Skillarium', 'library')}.`);
  if (name && !LIBRARY_NAME.test(name)) problems.push('Имя библиотеки — латинские буквы, цифры, точка, дефис или подчёркивание, без пробелов.');
  if (problems.length) return { code: 2, messages: problems };
  const { code, messages } = await callConnect(engine, { library: url, token, path: folder, name });
  // A chosen folder that is not a library would keep hiding the new connection.
  const chosen = readSettings().library;
  if (code === 0 && chosen && !isLibrary(chosen)) saveLibrary(undefined);
  return { code, messages };
});
// Versions for the settings window; a development checkout runs the repository's engine.
ipcMain.handle('about', (): About => ({
  app: app.getVersion(),
  packaged: app.isPackaged,
  engine: { path: engine, version: versionOf(engine) },
  channel: channelOf(engineHome()),
}));
ipcMain.handle('update-state', () => updates.state());
ipcMain.handle('check-update', () => updates.check());
ipcMain.handle('install-update', () => updates.install());
// The client reports the skills; how an agent may start each one comes from its SKILL.md.
ipcMain.handle('status', async (): Promise<Answer<Status>> => {
  const result = await run<StatusReport>('status');
  return { ...result, json: result.json && withInvocation(result.json) };
});
ipcMain.handle('register', async () => {
  const folder = await pickFolder('Папка проекта', 'openDirectory');
  return folder === null ? null : run('register', folder);
});
ipcMain.handle('unregister', (_event, project) => run('unregister', text(project)));
// With a library the project gets that library's copy ("owner/repo:name"), else the global one.
ipcMain.handle('bind', (_event, project, name, library) => (library
  ? run('bind', text(project), skill(name), libraryName(library)) : run('bind', text(project), skill(name))));
// name: the entry as the project file has it.
ipcMain.handle('unbind', (_event, project, name, choice) => {
  if (choice !== undefined && choice !== 'global' && choice !== 'library') throw new Error('Invalid choice');
  return choice ? run('unbind', text(project), entry(name), choice) : run('unbind', text(project), entry(name));
});
ipcMain.handle('global', (_event, name, enabled) => run('global', skill(name), enabled ? 'on' : 'off'));
// The update policy, conflicts and their resolution belong to one library (its folder).
ipcMain.handle('policy', (_event, name, auto, library) => runIn(libraryPath(library), ['policy', skill(name), auto ? 'auto' : 'confirm']));
ipcMain.handle('conflicts', (_event, library) => runIn<ConflictReport>(libraryPath(library), ['conflicts']));
ipcMain.handle('prefer', (_event, name, library) => run('prefer', skill(name), library === 'auto' ? 'auto' : libraryName(library)));
ipcMain.handle('order', (_event, names) => {
  if (!Array.isArray(names) || !names.length || names.length > 20) throw new Error('Invalid library order');
  return run('order', ...names.map(libraryName));
});
// The client refuses (exit 1, with the reason) while the clone has unpublished changes.
ipcMain.handle('disconnect', (_event, name, force) => (force
  ? run('disconnect', libraryName(name), '--force') : run('disconnect', libraryName(name))));
ipcMain.handle('resolve', (_event, library, request) => runIn(libraryPath(library), ['resolve', 'request'], resolution(request)));

// --- The app itself ----------------------------------------------------------------------------------

function createWindow(): void {
  window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 720,
    minHeight: 480,
    title: 'Skillarium — скиллы в проектах',
    backgroundColor: '#f4f5fb',
    icon: app.isPackaged ? path.join(process.resourcesPath, 'icon.png')
      : path.join(repositoryRoot, 'assets', 'brand', 'png', 'skillarium-icon-256.png'),
    webPreferences: {
      preload: path.join(app.getAppPath(), 'dist', 'main', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.removeMenu();
  void window.loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'index.html'));
}

const RETRY = 60 * 60 * 1000;

// The app's own engine becomes current: schedules and the skillarium command run it. They
// need Node.js of their own; until it is there and starts, an older engine stays current.
// This window works either way: the client in it is the app's.
async function useBundledEngine(): Promise<void> {
  const bundled = path.join(process.resourcesPath, 'engine');
  const deploy = async (mayDownload: boolean): Promise<boolean> => {
    try { return await deployBundledEngine(new Terminal(), bundled, engineHome(), mayDownload); } catch (error) {
      console.error(error);
      return false;
    }
  };
  const bringRuntime = async (): Promise<void> => {
    if (!await deploy(true)) setTimeout(bringRuntime, RETRY).unref();
  };
  if (!await deploy(false)) void bringRuntime();
  const current = path.join(engineHome(), 'current');
  engine = versionOf(current) === null ? bundled : current;
}

void app.whenReady().then(async () => {
  const carried = app.isPackaged ? path.join(process.resourcesPath, 'engine') : repositoryRoot;
  useLockHelper(path.join(carried, 'client', 'dist', 'flock'));
  // Chromium also knows proxy scripts of the system, which the client itself does not read.
  useSystemProxy(async (url) => {
    const [first = ''] = (await session.defaultSession.resolveProxy(url)).split(';');
    const server = /^(PROXY|HTTPS)\s+(\S+)$/.exec(first.trim());
    const address = server ? `${server[1] === 'HTTPS' ? 'https' : 'http'}://${server[2]}` : '';
    return address ? { HTTP_PROXY: address, HTTPS_PROXY: address } : {};
  });
  if (app.isPackaged) await useBundledEngine();
  createWindow();
  updates.start((state: UpdateState) => {
    // A closed window throws, and an updater event has no caller to catch that.
    if (window && !window.isDestroyed()) window.webContents.send('update', state);
  }, channelOf(engineHome()));
});
app.on('window-all-closed', () => app.quit());
