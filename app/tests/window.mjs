// Starts the built app and gives its window. On Windows the window is WebView2, which speaks
// the protocol of Chromium: Playwright drives it like a browser. On Linux it is WebKitGTK,
// which only its own driver can reach: tests ask questions with page.evaluate.
import { chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform === 'win32';

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer().on('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** Calls until it succeeds. */
export async function until(action, seconds = 60) {
  for (const deadline = Date.now() + seconds * 1000; ;) {
    try { return await action(); } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => { setTimeout(resolve, 200); });
    }
  }
}

/** Deletes a profile: the processes of WebView2 live a little longer than the window. */
export const remove = (folder) => until(() => fs.rmSync(folder, { recursive: true, force: true }), 30);

/** Playwright's page in the browser of this port. */
export async function pageOf(port, address) {
  const browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`));
  const page = await until(() => {
    const found = browser.contexts()[0].pages().find((item) => item.url().startsWith(address));
    if (!found) throw new Error('The app has no window.');
    return found;
  });
  await page.waitForFunction(() => window.skills);
  return { browser, page };
}

/** The environment of an app whose window a test takes. */
export const DEBUGGED = { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=0' };

/**
 * Starts the app and takes its window: WebView2 chooses a port and writes it into its profile.
 * It ignores this variable when it runs as administrator; there the policy of the machine
 * says the same, see .github/workflows/tests.yml.
 */
export async function start(program, env, options = {}) {
  const file = path.join(env.LOCALAPPDATA, 'io.github.seekeer.skillarium', 'EBWebView', 'DevToolsActivePort');
  fs.rmSync(file, { force: true });
  const child = spawn(program, [], { env: { ...env, ...DEBUGGED }, stdio: 'inherit', ...options });
  const gone = new Promise((resolve) => { child.on('exit', resolve); });
  try {
    const port = await until(() => Number(fs.readFileSync(file, 'utf8').split('\n')[0]));
    return { ...await pageOf(port, 'http://tauri.localhost'), pid: child.pid, gone };
  } catch (error) {
    quit(child.pid, '/F', '/T');
    throw error;
  }
}

/** Windows: closes, minimizes or looks at the window of the app, see window.ps1. */
export function onScreen(pid, action = 'look') {
  const script = path.join(appDir, 'tests', 'window.ps1');
  return execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Id', String(pid), '-Do', action], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

/** Windows: closes the window of the app; with /F it ends the process instead. */
export function quit(pid, ...force) {
  if (!force.length) {
    onScreen(pid, 'close');
    return;
  }
  try { execFileSync('taskkill', ['/pid', String(pid), ...force], { stdio: 'ignore' }); } catch { /* it is gone */ }
}

async function openOnWindows(program, env) {
  const { browser, page, pid, gone } = await start(program, env);
  return {
    page,
    pid,
    gone,
    /** Closes the window as a person does and waits for the app. */
    async close() {
      await browser.close();
      quit(pid);
      const timer = setTimeout(() => quit(pid, '/F', '/T'), 15_000);
      await gone;
      clearTimeout(timer);
    },
  };
}

/** Linux: ends every program that was started in this profile. */
export function endAll(home) {
  for (const pid of fs.readdirSync('/proc').filter((name) => Number(name))) {
    try {
      if (fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`HOME=${home}`)) process.kill(Number(pid));
    } catch { /* it is gone, or belongs to another user */ }
  }
}

async function openOnLinux(program, env) {
  const port = await freePort();
  const driver = spawn('WebKitWebDriver', [`--port=${port}`], { env: { ...env, TAURI_WEBVIEW_AUTOMATION: 'true' }, stdio: 'inherit' });
  const ask = async (method, address, body) => {
    const answer = await fetch(`http://127.0.0.1:${port}/session${address}`, { method, body: body && JSON.stringify(body) });
    const { value } = await answer.json();
    if (!answer.ok) throw new Error(`${value.error}: ${value.message}`);
    return value;
  };
  await until(() => fetch(`http://127.0.0.1:${port}/status`));
  const { sessionId } = await ask('POST', '', { capabilities: { alwaysMatch: { 'webkitgtk:browserOptions': { binary: program, args: [] } } } })
    .catch((error) => { endAll(env.HOME); throw error; });
  const evaluate = async (action, argument) => {
    const script = `const done = arguments[1];
      Promise.resolve((${action})(arguments[0])).then((value) => done({ value }), (error) => done({ error: String(error?.message || error) }));`;
    const { value, error } = await ask('POST', `/${sessionId}/execute/async`, { script, args: [argument ?? null] });
    if (error) throw new Error(error);
    return value;
  };
  await until(async () => { if (!await evaluate(() => Boolean(window.skills))) throw new Error('The app has no window.'); });
  return {
    page: { evaluate },
    async close() {
      const gone = new Promise((resolve) => { driver.on('exit', resolve); });
      endAll(env.HOME);
      await gone;
    },
  };
}

export const open = windows ? openOnWindows : openOnLinux;
