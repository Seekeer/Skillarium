// Archives in memory: tar (engine and Node on Linux, `git archive`) and zip (Windows).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Failure } from './system.ts';

export interface ArchiveFile {
  name: string;
  kind: 'file' | 'folder' | 'other';
  executable: boolean;
  data: Buffer;
}

/** Entries of a tar archive, with long names of the pax and GNU formats. */
export function* readTar(archive: Buffer): Generator<ArchiveFile> {
  let longName = '';
  for (let at = 0; at + 512 <= archive.length;) {
    const header = archive.subarray(at, at + 512);
    const text = (from: number, length: number): string => {
      const field = header.subarray(from, from + length);
      const end = field.indexOf(0);
      return field.subarray(0, end < 0 ? length : end).toString('utf8');
    };
    const number = (from: number, length: number): number => parseInt(text(from, length).trim() || '0', 8);
    if (header[0] === 0) return;
    const size = number(124, 12);
    const type = text(156, 1);
    const data = archive.subarray(at + 512, at + 512 + size);
    if (!Number.isInteger(size) || data.length !== size) throw new Failure('Broken archive.');
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      longName = paxPath(data) || longName;
      continue;
    }
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }
    if (type === 'g') continue;
    const prefix = text(257, 5) === 'ustar' ? text(345, 155) : '';
    const name = longName || (prefix ? `${prefix}/` : '') + text(0, 100);
    longName = '';
    const kind = type === '5' ? 'folder' : type === '' || type === '0' ? 'file' : 'other';
    yield { name, kind, executable: (number(100, 8) & 0o111) !== 0, data };
  }
}

function paxPath(data: Buffer): string {
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at);
    const length = Number(data.subarray(at, space).toString('latin1'));
    if (space < 0 || !(length > 0)) break;
    const record = data.subarray(space + 1, at + length - 1).toString('utf8');
    if (record.startsWith('path=')) return record.slice(5);
    at += length;
  }
  return '';
}

/** Entries of a zip archive, read through its central directory; wanted limits what is unpacked. */
export function* readZip(archive: Buffer, wanted: (name: string) => boolean = () => true): Generator<ArchiveFile> {
  const end = archive.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Failure('Broken archive.');
  let at = archive.readUInt32LE(end + 16);
  for (let left = archive.readUInt16LE(end + 10); left > 0; left -= 1) {
    if (archive.readUInt32LE(at) !== 0x02014b50) throw new Failure('Broken archive.');
    const method = archive.readUInt16LE(at + 10);
    const packed = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const mode = archive.readUInt32LE(at + 38) >>> 16;
    const local = archive.readUInt32LE(at + 42);
    at += 46 + nameLength + archive.readUInt16LE(at + 30) + archive.readUInt16LE(at + 32);
    if (!wanted(name)) continue;
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const raw = archive.subarray(start, start + packed);
    if (method !== 0 && method !== 8) throw new Failure('Unsupported archive.');
    yield {
      name,
      kind: name.endsWith('/') ? 'folder' : 'file',
      executable: (mode & 0o111) !== 0,
      data: method === 8 ? zlib.inflateRawSync(raw) : raw,
    };
  }
}

/** Writes the files of an archive into a new folder; paths that leave it are refused. */
export function unpack(files: Iterable<ArchiveFile>, folder: string): void {
  for (const { name, kind, executable, data } of files) {
    const target = path.resolve(folder, name);
    if (target !== folder && !target.startsWith(folder + path.sep)) throw new Failure(`Unsafe path in an archive: ${name}`);
    if (kind === 'folder') fs.mkdirSync(target, { recursive: true });
    else if (kind === 'file') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, { mode: executable ? 0o755 : 0o644 });
    } else throw new Failure(`Unsupported entry in an archive: ${name}`);
  }
}
