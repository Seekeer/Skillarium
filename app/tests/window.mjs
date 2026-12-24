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

/** For the environment of an app whose window is taken with connect(port). */
export const debugging = (port) => ({ WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` });

/** Playwright's page of a running app. */
export async function connect(port) {
  const browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`));
  const page = await until(() => {
    const found = browser.contexts()[0].pages().find((item) => item.url().startsWith('http://tauri.localhost'));
    if (!found) throw new Error('The app has no window.');
    return found;
  });
  await page.waitForFunction(() => window.skills);
  return { browser, page };
}

export function quit(pid, ...force) {
  try { execFileSync('taskkill', ['/pid', String(pid), ...force], { stdio: 'ignore' }); } catch { /* it is gone */ }
}

async function openOnWindows(program, env) {
  const port = await freePort();
  const child = spawn(program, [], { env: { ...env, ...debugging(port) }, stdio: 'inherit' });
  const gone = new Promise((resolve) => { child.on('exit', resolve); });
  let session;
  try { session = await connect(port); } catch (error) {
    quit(child.pid, '/F', '/T');
    throw error;
  }
  return {
    page: session.page,
    gone,
    /** Closes the window as a person does and waits for the app. */
    async close() {
      await session.browser.close();
      quit(child.pid);
      const timer = setTimeout(() => quit(child.pid, '/F', '/T'), 15_000);
      await gone;
      clearTimeout(timer);
    },
  };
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
    .catch((error) => { driver.kill(); throw error; });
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
      await ask('DELETE', `/${sessionId}`).catch(() => {}); // the app may have quit
      driver.kill();
    },
  };
}

export const open = windows ? openOnWindows : openOnLinux;
