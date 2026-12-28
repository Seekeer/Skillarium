// Stands in for GitHub Releases: SKILLARIUM_RELEASES and SKILLARIUM_API of the client.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

export const sha = (data, form = 'hex') => createHash('sha512').update(data).digest(form);

/** answers: path -> what is there, a Buffer or a value for JSON; it may change later. */
export async function serve(answers) {
  const server = http.createServer((request, response) => {
    const answer = answers[request.url.split('?')[0]];
    if (answer === undefined) return response.writeHead(404).end();
    response.end(Buffer.isBuffer(answer) ? answer : JSON.stringify(answer));
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = `http://127.0.0.1:${server.address().port}`;
  return { address, answers, env: { SKILLARIUM_RELEASES: `${address}/releases`, SKILLARIUM_API: `${address}/api` }, stop: () => server.close() };
}

/** The feed of a release with this app for both systems, as release/build_engine.py writes it. */
export function feed(address, version, name, data, sha512 = sha(data)) {
  const entry = { file: name, url: `${address}/files/${name}`, sha512, size: data.length };
  return { version, channel: version.includes('-') ? 'beta' : 'stable', format: { min: 1, max: 1 }, engine: { windows: entry, linux: entry },
    app: { windows: entry, linux: entry } };
}

export const read = (file) => fs.readFileSync(file);
