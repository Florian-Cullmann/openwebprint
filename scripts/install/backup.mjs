import { randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { extractArchive, regularFile, safeName, writeArchive } from './backup-archive.mjs';

const formatVersion = 1;
const databaseVersion = 2;
const databaseName = 'openwebprint.sqlite';
const databaseEntry = `data/${databaseName}`;
const configEntry = 'config.json';
const sidecars = ['-wal', '-shm', '-journal'];
const interruption =
  'The server restarted during this operation. Check the device before trying again.';
const terminal = new Set(['completed', 'canceled', 'failed', 'awaiting-review']);
const contains = (parent, path) => {
  const part = relative(parent, path);
  return part !== '..' && !part.startsWith('../') && !isAbsolute(part);
};
const absolute = (path) =>
  typeof path === 'string' &&
  isAbsolute(path) &&
  resolve(path) === path &&
  !/[\x00-\x1f\x7f\\]/.test(path);
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

async function validateConfig(path) {
  await regularFile(path);
  const c = await json(path);
  if (
    !object(c) ||
    !Number.isInteger(c.port) ||
    c.port < 1024 ||
    c.port > 65535 ||
    (c.cupsServer &&
      (typeof c.cupsServer !== 'string' ||
        !/^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(c.cupsServer)))
  )
    throw new Error('Invalid native config.json.');
}

async function releaseVersion(app) {
  const { version } = await json(join(app, 'release.json'));
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version))
    throw new Error('Invalid native release version.');
  return version;
}

function checkDatabase(db) {
  db.exec('PRAGMA trusted_schema=OFF');
  if (db.prepare('PRAGMA user_version').get().user_version !== databaseVersion)
    throw new Error('Incompatible backup database version.');
  if (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger', 'view')").get() ||
    db
      .prepare(
        "SELECT count(*) AS count FROM pragma_table_list WHERE schema='main' AND type='table' AND name IN ('settings', 'devices', 'jobs', 'users', 'sessions')",
      )
      .get().count !== 5
  )
    throw new Error('Invalid backup database schema.');
  if (
    db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  )
    throw new Error('Backup database failed its SQLite integrity check.');
}

// The portable database references archive entries, never live absolute paths.
// Only persisted documents and recovery pages are copied, not transient scan
// work, thumbnails, or arbitrary contents of the configured scan folders.
async function rewriteDatabase(path, visit, jobRoot) {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    checkDatabase(db);
    db.exec('PRAGMA journal_mode=DELETE; BEGIN');
    const storage = db.prepare("SELECT value FROM settings WHERE key='scan-root'").get();
    if (storage) {
      db.prepare("UPDATE settings SET value=? WHERE key='scan-root'").run(
        await visit(storage.value, 'directory'),
      );
    }
    const update = db.prepare('UPDATE jobs SET data=? WHERE id=?');
    for (const row of db.prepare('SELECT id, mode, data FROM jobs').all()) {
      const job = JSON.parse(row.data);
      if (
        !object(job) ||
        job.id !== row.id ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(job.id) ||
        job.mode !== row.mode ||
        !['hardware', 'demo'].includes(job.mode) ||
        !['print', 'scan'].includes(job.kind) ||
        (job.hasFile && !job.filePath)
      )
        throw new Error('Invalid job record in backup database.');

      const externalRoot = jobRoot?.(job);
      const map = (value, type = 'file') => visit(value, type, externalRoot);
      if (job.scanDirectory !== undefined) {
        if (
          typeof job.scanDirectory !== 'string' ||
          basename(job.scanDirectory) !== `${job.id}.pages`
        )
          throw new Error('Invalid managed scan directory.');
        job.scanDirectory = await map(job.scanDirectory, 'directory');
      }
      for (const key of ['filePath', 'previewPath']) {
        if (job[key] !== undefined) job[key] = await map(job[key]);
      }
      const mapPages = async (pages) => {
        if (!Array.isArray(pages)) throw new Error('Invalid scan pages in backup database.');
        for (const page of pages) page.path = await map(page.path);
      };
      if (job.scanPages !== undefined) await mapPages(job.scanPages);
      if (job.scanRecovery !== undefined) {
        if (!object(job.scanRecovery)) throw new Error('Invalid scan recovery.');
        job.scanRecovery.directory = await map(job.scanRecovery.directory, 'directory');
        if (
          !job.scanDirectory ||
          job.scanDirectory === job.scanRecovery.directory ||
          !contains(job.scanDirectory, job.scanRecovery.directory)
        )
          throw new Error('Invalid scan recovery directory.');
        await mapPages(job.scanRecovery.pages);
      }

      // Never query or cancel a daemon job by an ID from another point in
      // time. Keep saved documents and allow an explicit new print only.
      delete job.externalId;
      delete job.scanWorkPath;
      if (!terminal.has(job.status)) {
        job.status = job.scanRecovery?.manualDuplex
          ? 'awaiting-review'
          : job.kind === 'print'
            ? 'unknown'
            : job.hasFile
              ? 'completed'
              : 'failed';
        job.error = interruption;
      }
      update.run(JSON.stringify(job), row.id);
    }
    db.exec('DELETE FROM sessions; COMMIT');
    checkDatabase(db);
  } finally {
    db.close();
  }
}

async function snapshotDatabase(source, target) {
  await regularFile(source);
  for (const suffix of sidecars) {
    await regularFile(source + suffix).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  // SQLite's backup API includes committed WAL data, unlike copying only the
  // main database file after an unclean shutdown.
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    checkDatabase(db);
    await sqliteBackup(db, target);
  } finally {
    db.close();
  }
}

export async function createBackup(root, archive) {
  const applicationVersion = await releaseVersion(join(root, 'app'));
  const config = join(root, configEntry);
  await validateConfig(config);
  const data = join(root, 'data');
  const realData = await realpath(data);
  const parent = await realpath(dirname(archive));
  if (contains(await realpath(root), parent) || contains(realData, parent))
    throw new Error('Choose a backup archive outside the installation directory.');
  const stage = await mkdtemp(join(parent, '.openwebprint-backup-'));
  try {
    const sources = new Map();
    const stagedConfig = join(stage, configEntry);
    await writeFile(stagedConfig, await readFile(config), { mode: 0o600 });
    sources.set(configEntry, stagedConfig);
    const stagedDb = join(stage, databaseName);
    await snapshotDatabase(join(realData, databaseName), stagedDb);
    sources.set(databaseEntry, stagedDb);
    const external = new Map();
    const externalIndex = (path) => {
      if (!external.has(path)) external.set(path, external.size);
      return external.get(path);
    };
    await rewriteDatabase(
      stagedDb,
      async (path, type, jobRoot) => {
        if (!absolute(path)) throw new Error('Invalid stored document path.');
        const internal = [data, realData].find((candidate) => contains(candidate, path));
        const source = internal ? realData : (jobRoot ?? (type === 'directory' ? path : null));
        const base = internal ?? source;
        if (!base || !contains(base, path) || (type === 'file' && base === path))
          throw new Error('Stored document is outside its managed scan folder.');
        const tail = relative(base, path);
        const prefix = internal ? 'data' : `external/${externalIndex(base)}`;
        const name = tail ? `${prefix}/${tail}` : prefix;
        if (
          !safeName(name) ||
          name.split('/').slice(0, 2).join('/').toLowerCase().startsWith(databaseEntry)
        )
          throw new Error('Unsafe stored document path.');
        if (type === 'file') {
          const file = join(source, tail);
          if ((await realpath(dirname(file))) !== dirname(file))
            throw new Error(`Stored document path traverses a symbolic link: ${file}`);
          await regularFile(file);
          sources.set(name, file);
        }
        return name;
      },
      (job) => {
        const path = job.scanDirectory ?? job.filePath ?? job.previewPath;
        return job.kind === 'scan' && absolute(path) ? dirname(path) : undefined;
      },
    );
    const externalScanRoots = [...external.keys()];
    if (!externalScanRoots.length) console.log('No external scan folders found.');
    for (const path of externalScanRoots)
      console.log(
        `External scan folder: ${JSON.stringify(path)} (only referenced documents included).`,
      );
    console.log(
      'Excluded: unreferenced files, scan work, thumbnail cache, logs, application files and the CUPS spool.',
    );
    const pending = join(stage, 'backup.zip');
    await writeArchive(pending, { formatVersion, applicationVersion, externalScanRoots }, sources);
    const file = await open(pending, 'r+');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
    // Publish only the complete archive, without overwriting an existing file.
    await link(pending, join(parent, basename(archive)));
    console.log(`Backup saved: ${archive}`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function restoreBackup(root, app, archive) {
  const confirmEmpty = async (allowed) => {
    if ((await readdir(root)).some((name) => !allowed.includes(name)))
      throw new Error('Restore requires an empty installation directory.');
  };
  await confirmEmpty(['operation.lock']);
  const applicationVersion = await releaseVersion(app);
  const stage = await mkdtemp(join(root, '.openwebprint-restore-'));
  const externalDir = `restored-scans-${randomUUID()}`;
  // Keep the unpacked SQLite file isolated from all document paths (including
  // filesystem-specific aliases for WAL/SHM names).
  const config = join(stage, 'metadata', configEntry);
  const database = join(stage, 'metadata', databaseName);
  const data = join(stage, 'data');
  function outputName(name, count) {
    if (!safeName(name)) throw new Error('Unsafe document path in backup.');
    if (name === 'data' || name.startsWith('data/')) {
      if (name.split('/').slice(0, 2).join('/').toLowerCase().startsWith(databaseEntry))
        throw new Error('A document path collides with backup metadata.');
      if (name.startsWith(`data/${externalDir}`)) throw new Error('Restore directory collision.');
      return name;
    }
    const match = /^external\/(0|[1-9]\d*)(\/.*)?$/.exec(name);
    if (!match || Number(match[1]) >= count) throw new Error('Unexpected backup path.');
    return `data/${externalDir}/${match[1]}${match[2] ?? ''}`;
  }

  try {
    const { files, manifest } = await extractArchive(
      archive,
      (manifest) => {
        if (!object(manifest) || manifest.formatVersion !== formatVersion)
          throw new Error('Unsupported backup format version.');
        if (manifest.applicationVersion !== applicationVersion)
          throw new Error(
            `Incompatible backup application version. Use a matching release (this is ${applicationVersion}).`,
          );
        if (
          !Array.isArray(manifest.files) ||
          !Array.isArray(manifest.externalScanRoots) ||
          !manifest.externalScanRoots.every(absolute) ||
          new Set(manifest.externalScanRoots).size !== manifest.externalScanRoots.length
        )
          throw new Error('Invalid backup manifest.');
      },
      ({ externalScanRoots }) =>
        (name) =>
          name === configEntry
            ? config
            : name === databaseEntry
              ? database
              : join(stage, outputName(name, externalScanRoots.length)),
    );
    if (!files.has(configEntry) || !files.has(databaseEntry))
      throw new Error('Backup is missing the configuration or database.');
    await validateConfig(config);
    const used = new Set([configEntry, databaseEntry]);
    await rewriteDatabase(database, async (name, type) => {
      const path = outputName(name, manifest.externalScanRoots.length);
      if (type === 'directory') await mkdir(join(stage, path), { recursive: true, mode: 0o700 });
      else {
        if (!files.has(name)) throw new Error(`Referenced document missing from backup: ${name}`);
        used.add(name);
      }
      return join(root, path);
    });
    if (used.size !== files.size) throw new Error('Backup contains unreferenced files.');
    await mkdir(data, { recursive: true, mode: 0o700 });
    for (const suffix of sidecars) {
      const exists = await lstat(join(data, databaseName + suffix)).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (exists) throw new Error('Unexpected SQLite sidecar in backup.');
    }
    await link(database, join(data, databaseName));

    await confirmEmpty(['operation.lock', basename(stage)]);
    // No installation files are published before full archive and database
    // validation. Roll back the first promotion if the second one fails.
    await link(config, join(root, configEntry));
    try {
      await rename(data, join(root, 'data'));
    } catch (error) {
      await rm(join(root, configEntry));
      throw error;
    }
    if (manifest.externalScanRoots.length)
      console.log(
        `External scan files restored under data/${externalDir}; original folders were not modified.`,
      );
    console.log(`Restore complete: ${root}. Install the same release there before starting it.`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
