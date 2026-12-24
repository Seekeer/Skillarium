// HTTP for the hosting API, release files and single-file skills. Certificates and the
// proxy are the machine's own, as they were for the native clients (.NET and curl).
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Failure, messageOf, run, system32, windows } from './system.ts';

export interface HttpRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** Largest answer accepted, in bytes. */
  limit?: number;
  /** A successful answer goes to this file instead of memory; a partial one (206) continues it. */
  file?: string;
}

export interface HttpResponse {
  status: number;
  body: Buffer;
  /** Address after redirects. */
  url: string;
}

/** No answer at all, unlike an error status. */
export class NetworkFailure extends Failure {}
export class TooLarge extends Failure {}

const IDLE_TIMEOUT = 30_000;

let certificates = false;
function trustSystemCertificates(): void {
  if (certificates) return;
  certificates = true;
  try {
    tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]);
  } catch { /* the bundled authorities stay */ }
}

interface ProxyVariables {
  HTTP_PROXY?: string;
  HTTPS_PROXY?: string;
  NO_PROXY?: string;
}

let systemProxy: (url: string) => Promise<ProxyVariables> = windowsProxy;

/** The app asks Chromium, which also reads the proxy scripts of the system. */
export function useSystemProxy(resolve: (url: string) => Promise<ProxyVariables>): void {
  systemProxy = resolve;
}

async function proxyFor(url: string): Promise<ProxyVariables> {
  const { env } = process;
  const own: ProxyVariables = {};
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'] as const) {
    const value = env[name.toLowerCase()] || env[name];
    if (value) own[name] = value;
  }
  return own.HTTP_PROXY || own.HTTPS_PROXY ? own : systemProxy(url).catch(() => own);
}

let windowsSettings: Promise<string> | null = null;
const scripted = new Map<string, Promise<ProxyVariables>>();

/** The proxy of the Windows settings, as .NET gave it to the clients before 1.0. */
async function windowsProxy(url: string): Promise<ProxyVariables> {
  if (!windows) return {};
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  windowsSettings ??= run(system32('reg.exe'), ['query', key]).then((result) => result.stdout.toString('latin1'));
  const settings = await windowsSettings;
  if (!hasProxyScript(settings)) return parseWindowsProxy(settings);
  const { origin } = new URL(url);
  if (!scripted.has(origin)) scripted.set(origin, askDotNet(origin));
  return scripted.get(origin)!;
}

export function hasProxyScript(settings: string): boolean {
  return /^\s*AutoConfigURL\s+REG_\w+\s+\S/m.test(settings);
}

/** Only .NET runs the proxy script (PAC) of the system for us. */
export async function askDotNet(origin: string): Promise<ProxyVariables> {
  const script = '[Net.WebRequest]::DefaultWebProxy.GetProxy([Uri]$env:SKILLARIUM_URL).AbsoluteUri';
  const result = await run(system32('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script],
    { env: { ...process.env, SKILLARIUM_URL: origin } });
  const address = result.stdout.toString('latin1').trim();
  // Without a proxy the answer is the address itself.
  if (result.code !== 0 || !/^https?:/.test(address) || new URL(address).origin === origin) return {};
  return { HTTP_PROXY: address, HTTPS_PROXY: address };
}

export function parseWindowsProxy(text: string): ProxyVariables {
  const value = (name: string): string => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, 'm').exec(text)?.[1] ?? '';
  const server = value('ProxyServer');
  if (Number(value('ProxyEnable')) !== 1 || !server) return {};
  const pick = (scheme: string): string => {
    const single = server.includes('=') ? new RegExp(`(?:^|;)${scheme}=([^;]+)`, 'i').exec(server)?.[1] ?? '' : server;
    return single && !single.includes('://') ? `http://${single}` : single;
  };
  const direct = value('ProxyOverride').split(';').map((item) => item.trim()).filter((item) => item && item !== '<local>');
  const result: ProxyVariables = { NO_PROXY: ['localhost', '127.0.0.1', '::1', ...direct].join(',') };
  if (pick('http')) result.HTTP_PROXY = pick('http');
  if (pick('https')) result.HTTPS_PROXY = pick('https');
  return result;
}

/** The answer once its headers are here; its body is still to be read. */
function send(options: HttpRequest, url: URL, agent: http.Agent): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    let answer: http.IncomingMessage | null = null;
    const sent = (url.protocol === 'https:' ? https : http).request(url, {
      method: options.method ?? 'GET',
      agent,
      timeout: IDLE_TIMEOUT,
      headers: {
        'User-Agent': 'skillarium',
        ...options.headers,
        ...(options.body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(options.body)) }),
      },
    }, (message) => {
      answer = message;
      resolve(message);
    });
    sent.on('timeout', () => (answer ?? sent).destroy(new Error('no answer in time')));
    sent.on('error', reject);
    sent.end(options.body);
  });
}

/**
 * Reads the body into memory or a file. Not in event handlers: what those throw (a full
 * disk, a file that is read-only) reaches no caller and ends the whole program.
 */
async function receive(answer: http.IncomingMessage, options: HttpRequest): Promise<Buffer> {
  const local = <T>(action: () => T): T => {
    try { return action(); } catch (error) { throw new Failure(`Cannot write ${options.file}: ${messageOf(error)}`); }
  };
  const chunks: Buffer[] = [];
  let size = 0;
  let file: number | null = null;
  try {
    if (options.file !== undefined && (answer.statusCode === 200 || answer.statusCode === 206)) {
      file = local(() => fs.openSync(options.file!, answer.statusCode === 206 ? 'a' : 'w'));
    }
    for await (const chunk of answer as AsyncIterable<Buffer>) {
      // Not writeSync, which may write only a part.
      if (file === null) chunks.push(chunk);
      else local(() => fs.writeFileSync(file!, chunk));
      size += chunk.length;
      if (options.limit !== undefined && size > options.limit) throw new TooLarge(`${options.url} is too large.`);
    }
  } finally {
    answer.destroy();
    if (file !== null) local(() => fs.closeSync(file!));
  }
  return Buffer.concat(chunks);
}

export async function request(options: HttpRequest, redirects = 5): Promise<HttpResponse> {
  const proxyEnv = await proxyFor(options.url);
  const url = new URL(options.url);
  const secure = url.protocol === 'https:';
  if (secure) trustSystemCertificates();
  const agent = secure ? new https.Agent({ proxyEnv: { ...proxyEnv } }) : new http.Agent({ proxyEnv: { ...proxyEnv } });
  let response: HttpResponse & { location: string };
  try {
    const answer = await send(options, url, agent);
    const body = await receive(answer, options);
    response = { status: answer.statusCode ?? 0, body, url: options.url, location: answer.headers.location ?? '' };
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new NetworkFailure(`Cannot reach ${url.origin}: ${messageOf(error)}`);
  } finally { agent.destroy(); }
  if (![301, 302, 303, 307, 308].includes(response.status) || !response.location) return response;
  if (redirects === 0) throw new NetworkFailure(`Too many redirects: ${options.url}`);
  const next = new URL(response.location, url);
  const headers = { ...options.headers };
  // A token is meant for the server it was given to.
  if (next.origin !== url.origin) delete headers.Authorization;
  return request({ ...options, url: next.href, headers }, redirects - 1);
}

/** Brings a file to its end, from where an earlier run stopped, from the first address that has it. */
export async function continueDownload(urls: string[], file: string): Promise<void> {
  const reasons: string[] = [];
  for (const url of urls) {
    const have = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    try {
      const { status } = await request({ url, file, headers: have ? { Range: `bytes=${have}-` } : {} });
      // 416: nothing is left to download.
      if (status === 200 || status === 206 || (status === 416 && have)) return;
      reasons.push(`${url}: ${status}`);
    } catch (error) {
      // Another address does not help a file that cannot be written.
      if (!(error instanceof NetworkFailure)) throw error;
      reasons.push(error.message);
    }
  }
  throw new NetworkFailure(`Download failed: ${reasons.join('; ')}`);
}

/** A file or a document; any status but 200 is a Failure. */
export async function download(url: string, headers: Record<string, string> = {}): Promise<Buffer> {
  const response = await request({ url, headers });
  if (response.status !== 200) throw new Failure(`Download failed (${response.status}): ${url}`);
  return response.body;
}
