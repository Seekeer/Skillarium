// HTTP for the hosting API, release files and single-file skills. Certificates and the
// proxy are the machine's own, as they were for the native clients (.NET and curl).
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

let windowsSettings: Promise<ProxyVariables> | null = null;
/** The proxy of the Windows settings; a proxy script (PAC) is not read here. */
async function windowsProxy(): Promise<ProxyVariables> {
  if (!windows) return {};
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  windowsSettings ??= run(system32('reg.exe'), ['query', key]).then((result) => parseWindowsProxy(result.stdout.toString('latin1')));
  return windowsSettings;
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

export async function request(options: HttpRequest, redirects = 5): Promise<HttpResponse> {
  const proxyEnv = await proxyFor(options.url);
  const url = new URL(options.url);
  const secure = url.protocol === 'https:';
  if (secure) trustSystemCertificates();
  const agent = secure ? new https.Agent({ proxyEnv: { ...proxyEnv } }) : new http.Agent({ proxyEnv: { ...proxyEnv } });
  const response = await new Promise<HttpResponse & { location: string }>((resolve, reject) => {
    const sent = (secure ? https : http).request(url, {
      method: options.method ?? 'GET',
      agent,
      timeout: IDLE_TIMEOUT,
      headers: {
        'User-Agent': 'skillarium',
        ...options.headers,
        ...(options.body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(options.body)) }),
      },
    }, (answer) => {
      const chunks: Buffer[] = [];
      let size = 0;
      answer.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
        if (options.limit !== undefined && size > options.limit) sent.destroy(new TooLarge(`${options.url} is too large.`));
      });
      answer.on('error', reject);
      answer.on('end', () => resolve({
        status: answer.statusCode ?? 0, body: Buffer.concat(chunks), url: options.url, location: answer.headers.location ?? '',
      }));
    });
    sent.on('timeout', () => sent.destroy(new Error('no answer in time')));
    sent.on('error', reject);
    sent.end(options.body);
  }).catch((error: unknown) => {
    if (error instanceof Failure) throw error;
    throw new NetworkFailure(`Cannot reach ${url.origin}: ${messageOf(error)}`);
  }).finally(() => agent.destroy());
  if (![301, 302, 303, 307, 308].includes(response.status) || !response.location) return response;
  if (redirects === 0) throw new NetworkFailure(`Too many redirects: ${options.url}`);
  const next = new URL(response.location, url);
  const headers = { ...options.headers };
  // A token is meant for the server it was given to.
  if (next.origin !== url.origin) delete headers.Authorization;
  return request({ ...options, url: next.href, headers }, redirects - 1);
}

/** A file or a document; any status but 200 is a Failure. */
export async function download(url: string, headers: Record<string, string> = {}): Promise<Buffer> {
  const response = await request({ url, headers });
  if (response.status !== 200) throw new Failure(`Download failed (${response.status}): ${url}`);
  return response.body;
}
