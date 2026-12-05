import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { openPromise } from 'yauzl';
import { ZipFile } from 'yazl';

const manifestName = 'manifest.json';
const manifestLimit = 8 * 1024 * 1024;
const entryLimit = 100_000;
const privateFile = 0o100600;

export function safeName(name) {
  return (
    typeof name === 'string' &&
    name.length <= 4096 &&
    !/[\\\x00-\x1f\x7f]/.test(name) &&
    name.split('/').every((part) => part && part !== '.' && part !== '..')
  );
}

export async function regularFile(path) {
  if (!(await lstat(path)).isFile()) throw new Error(`Not a regular file: ${path}`);
}

export async function writeArchive(path, metadata, sources) {
  if (sources.size + 1 > entryLimit) throw new Error('Too many files for this backup format.');
  const zip = new ZipFile();
  const files = [];
  let active;
  zip.on('error', (error) => zip.outputStream.destroy(error));
  async function* read(name, source) {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(source, {
      flags: constants.O_RDONLY | constants.O_NOFOLLOW,
    })) {
      size += chunk.length;
      hash.update(chunk);
      yield chunk;
    }
    files.push({ name, size, sha256: hash.digest('hex') });
  }
  const add = (name, stream) => {
    zip.addReadStreamLazy(name, { mode: privateFile }, (callback) => {
      active = Readable.from(stream(), { objectMode: false });
      active.on('error', (error) => zip.outputStream.destroy(error));
      callback(null, active);
    });
  };
  const output = pipeline(zip.outputStream, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
  try {
    for (const [name, source] of sources) add(name, () => read(name, source));
    // yazl consumes lazy streams in entry order. Hash the bytes actually written,
    // not a separate read that could disagree with the ZIP contents.
    add(manifestName, function* () {
      const content = Buffer.from(JSON.stringify({ ...metadata, files }, null, 2) + '\n');
      if (content.length > manifestLimit) throw new Error('The backup manifest is too large.');
      yield content;
    });
    zip.end();
    await output;
  } catch (error) {
    zip.outputStream.destroy(error);
    await output.catch(() => {});
    throw error;
  } finally {
    active?.destroy();
  }
}

export async function extractArchive(path, validateManifest, destination) {
  await regularFile(path);
  const zip = await openPromise(path, { autoClose: false, strictFileNames: true });
  try {
    if (zip.entryCount > entryLimit) throw new Error('Too many entries in the backup archive.');
    const entries = new Map();
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      // Only our regular file entries are allowed: never create archive links,
      // directories, devices or files with an archive-supplied mode/owner.
      if (
        !safeName(name) ||
        entry.externalFileAttributes >>> 16 !== privateFile ||
        entries.has(name)
      )
        throw new Error(`Unsafe or duplicate backup entry: ${JSON.stringify(name)}`);
      entries.set(name, entry);
    }
    const manifestEntry = entries.get(manifestName);
    if (!manifestEntry || manifestEntry.uncompressedSize > manifestLimit)
      throw new Error('Missing or oversized backup manifest.');
    const manifest = JSON.parse(
      (await buffer(await zip.openReadStreamPromise(manifestEntry))).toString(),
    );
    validateManifest(manifest);
    entries.delete(manifestName);
    if (manifest.files.length !== entries.size) throw new Error('Backup file inventory mismatch.');

    const files = new Set();
    for (const file of manifest.files) {
      const entry = entries.get(file?.name);
      if (
        !entry ||
        files.has(file.name) ||
        file.size !== entry.uncompressedSize ||
        typeof file.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(file.sha256)
      )
        throw new Error('Backup file inventory mismatch.');
      files.add(file.name);
    }
    const pathFor = destination(manifest);
    // Resolve the complete inventory before writing any file, even in staging.
    const paths = manifest.files.map(({ name }) => pathFor(name));
    for (const [i, { name, sha256 }] of manifest.files.entries()) {
      const target = paths[i];
      const hash = createHash('sha256');
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await pipeline(
        await zip.openReadStreamPromise(entries.get(name)),
        async function* (source) {
          for await (const chunk of source) {
            hash.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(target, { flags: 'wx', mode: 0o600 }),
      );
      if (hash.digest('hex') !== sha256) throw new Error(`Checksum mismatch: ${name}`);
    }
    return { files, manifest };
  } finally {
    zip.close();
  }
}
