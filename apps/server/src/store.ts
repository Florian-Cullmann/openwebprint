import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DEFAULT_PRINT_SCALING,
  DEFAULT_RETENTION,
  publicMessageParts,
  publicMessageText,
  type Device,
  type Job,
  type HistoryFilters,
  type HistoryDevice,
  type Mode,
  type ScanPage,
  type RetentionPolicy,
} from '@openwebprint/shared';
import { expiry } from './retention.js';

export interface JobPageOptions extends HistoryFilters {
  limit: number;
  before?: { createdAt: string; id: string };
}

export interface StoredScanPage extends ScanPage {
  path: string;
  // Acquisition DPI belongs to this page, not the most recent job options.
  resolution?: number;
}
export interface StoredJob extends Job {
  scanPages?: StoredScanPage[];
  scanDirectory?: string;
  scanWorkPath?: string;
  scanRecovery?: {
    revision: string;
    baseRevision?: string;
    directory: string;
    pages: (StoredScanPage & { number: number })[];
    error?: string;
    manualDuplex?: { frontCount: number; deviceAddress: string; frontError?: string };
  };
  externalId?: string;
  filePath?: string;
  previewPath?: string;
}
const hasDocumentReference = `(json_extract(data, '$.filePath') IS NOT NULL
  OR json_extract(data, '$.scanRecovery') IS NOT NULL)`;

export class Store {
  readonly db: DatabaseSync;
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'openwebprint.sqlite'));
    this.db.function('owp_lower', { deterministic: true }, (value) =>
      typeof value === 'string' ? value.toLowerCase() : null,
    );
    chmodSync(join(directory, 'openwebprint.sqlite'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, mode TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, mode TEXT NOT NULL, created TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_history ON jobs (mode, created DESC, id DESC);
      CREATE INDEX IF NOT EXISTS jobs_document_usage ON jobs (mode, created DESC, id DESC)
        WHERE ${hasDocumentReference};
      CREATE INDEX IF NOT EXISTS jobs_kind_history ON jobs (mode, json_extract(data, '$.kind'), created DESC, id DESC);
      `);
    this.migrateUsers();
  }
  private migrateUsers() {
    const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if (version > 2) throw new Error('This database requires a newer version of openwebprint.');
    if (version === 2) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE UNIQUE, password TEXT NOT NULL, createdAt TEXT NOT NULL);`,
      );
      const legacyPassword = this.setting('password');
      if (legacyPassword) {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO users (id, username, password, createdAt) VALUES (?, ?, ?, ?)',
          )
          .run(
            randomUUID(),
            this.setting('username') ?? 'admin',
            legacyPassword,
            new Date().toISOString(),
          );
      }
      // Existing passwords are preserved. Legacy sessions cannot identify a user and expire here.
      this.db.exec(`DROP TABLE IF EXISTS sessions;
        CREATE TABLE sessions (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);
        DELETE FROM settings WHERE key IN ('username', 'password');
        PRAGMA user_version=2; COMMIT;`);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  setting(key: string): string | undefined {
    return (
      this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as
        { value: string } | undefined
    )?.value;
  }
  set(key: string, value: string) {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, value);
  }
  deleteSetting(key: string) {
    this.db.prepare('DELETE FROM settings WHERE key=?').run(key);
  }
  devices(mode: Mode): Device[] {
    return this.db
      .prepare('SELECT data FROM devices WHERE mode=?')
      .all(mode)
      .map((r) => JSON.parse(String(r.data)));
  }
  device(id: string, mode: Mode): Device | undefined {
    return this.devices(mode).find((d) => d.id === id);
  }
  putDevice(device: Device) {
    this.db
      .prepare(
        'INSERT INTO devices (id, mode, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET mode=excluded.mode, data=excluded.data',
      )
      .run(device.id, device.mode, JSON.stringify(device));
  }
  deleteDevice(id: string, mode: Mode) {
    this.db.prepare('DELETE FROM devices WHERE id=? AND mode=?').run(id, mode);
  }
  jobs(mode: Mode): StoredJob[] {
    return this.db
      .prepare('SELECT data FROM jobs WHERE mode=? ORDER BY created DESC')
      .all(mode)
      .map((r) => JSON.parse(String(r.data)));
  }
  documentJobs(mode: Mode, limit: number): StoredJob[] {
    return this.db
      .prepare(
        `SELECT data FROM jobs WHERE mode=? AND ${hasDocumentReference}
        ORDER BY created DESC, id DESC LIMIT ?`,
      )
      .all(mode, limit)
      .map((row) => JSON.parse(String(row.data)));
  }
  private jobWhere(
    mode: Mode,
    { kind, filter, search, deviceId, status, from, until }: HistoryFilters,
  ) {
    const where = ['mode=?'];
    const params: (string | number)[] = [mode];
    if (kind) {
      where.push("json_extract(data, '$.kind')=?");
      params.push(kind);
    }
    if (filter === 'active')
      where.push("json_extract(data, '$.status') NOT IN ('completed', 'canceled', 'failed')");
    if (filter === 'completed') where.push("json_extract(data, '$.status')='completed'");
    if (search) {
      where.push("instr(owp_lower(json_extract(data, '$.title')), ?) > 0");
      params.push(search.toLowerCase());
    }
    for (const [field, value] of [
      ['deviceId', deviceId],
      ['status', status],
    ] as const) {
      if (value) {
        where.push(`json_extract(data, '$.${field}')=?`);
        params.push(value);
      }
    }
    if (from) {
      where.push('created >= ?');
      params.push(from);
    }
    if (until) {
      where.push('created < ?');
      params.push(until);
    }
    return { where, params };
  }
  jobStats(mode: Mode, { before, ...options }: Omit<JobPageOptions, 'limit'>) {
    const { where, params } = this.jobWhere(mode, options);
    const position = before ? 'COUNT(*) FILTER (WHERE (created, id) >= (?, ?))' : '0';
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, ${position} AS offset FROM jobs WHERE ${where.join(' AND ')}`,
      )
      .get(...(before ? [before.createdAt, before.id, ...params] : params))!;
    return { total: Number(row.total), offset: Number(row.offset) };
  }
  jobPage(mode: Mode, { limit, before, ...filters }: JobPageOptions): StoredJob[] {
    const { where, params } = this.jobWhere(mode, filters);
    if (before) {
      where.push('(created, id) < (?, ?)');
      params.push(before.createdAt, before.id);
    }
    return this.db
      .prepare(
        `SELECT data FROM jobs WHERE ${where.join(' AND ')} ORDER BY created DESC, id DESC LIMIT ?`,
      )
      .all(...params, limit)
      .map((row) => JSON.parse(String(row.data)));
  }
  historyDevices(mode: Mode, kind?: Job['kind']): HistoryDevice[] {
    const { where, params } = this.jobWhere(mode, { kind });
    // Use the newest historical name per ID, including devices removed from setup.
    return this.db
      .prepare(
        `SELECT id, name FROM (
      SELECT json_extract(data, '$.deviceId') AS id, json_extract(data, '$.deviceName') AS name,
        ROW_NUMBER() OVER (PARTITION BY json_extract(data, '$.deviceId') ORDER BY created DESC, jobs.id DESC) AS position
      FROM jobs WHERE ${where.join(' AND ')}
    ) WHERE position=1 ORDER BY owp_lower(name), id`,
      )
      .all(...params) as unknown as HistoryDevice[];
  }
  job(id: string, mode: Mode): StoredJob | undefined {
    const row = this.db.prepare('SELECT data FROM jobs WHERE id=? AND mode=?').get(id, mode);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  putJob(job: StoredJob) {
    this.db
      .prepare('INSERT OR REPLACE INTO jobs VALUES (?, ?, ?, ?)')
      .run(job.id, job.mode, job.createdAt, JSON.stringify(job));
  }
  deleteJob(id: string, mode: Mode) {
    this.db.prepare('DELETE FROM jobs WHERE id=? AND mode=?').run(id, mode);
  }
  close() {
    this.db.close();
  }
}
export function publicJob(
  {
    externalId: _externalId,
    filePath: _filePath,
    previewPath: _previewPath,
    scanPages: _scanPages,
    scanDirectory: _scanDirectory,
    scanWorkPath: _scanWorkPath,
    scanRecovery: _scanRecovery,
    ...job
  }: StoredJob,
  policy: RetentionPolicy = DEFAULT_RETENTION,
): Job {
  if (job.error) {
    job.errorMessages = publicMessageParts(job.error);
    job.error = job.errorMessages
      .map(({ code, params }) => publicMessageText(code, params))
      .join(' ');
  }
  if (_scanRecovery && Date.now() < expiry(job, policy))
    job.recovery = {
      revision: _scanRecovery.revision,
      pageNumbers: _scanRecovery.pages.map((page) => page.number),
      ...(_scanRecovery.manualDuplex && {
        manualDuplex: {
          frontCount: _scanRecovery.manualDuplex.frontCount,
          scanningBacks: !!_scanWorkPath && dirname(_scanWorkPath) === _scanRecovery.directory,
          pageIds: _scanRecovery.pages.map((page) => page.id),
        },
      }),
      expiresAt: new Date(expiry(job, policy)).toISOString(),
    };
  if (job.kind === 'print' && 'copies' in job.options && job.options.scaling === undefined)
    job.options = { ...job.options, scaling: DEFAULT_PRINT_SCALING };
  if (job.hasFile) job.expiresAt = new Date(expiry(job, policy)).toISOString();
  if (job.kind === 'scan' && job.hasFile) {
    job.pages = storedScanPages({ ...job, scanPages: _scanPages, previewPath: _previewPath }).map(
      ({ id, rotation, crop }) => ({ id, rotation, ...(crop ? { crop } : {}) }),
    );
    job.scanRevision ??= job.updatedAt;
  }
  return job;
}

export function storedScanPages(job: StoredJob): StoredScanPage[] {
  return (
    job.scanPages ??
    (job.hasFile && job.previewPath
      ? [{ id: job.id, rotation: 0 as const, path: job.previewPath }]
      : [])
  );
}
