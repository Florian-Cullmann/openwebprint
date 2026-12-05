import { lstat, stat, statfs } from 'node:fs/promises';
import { dirname, join, normalize } from 'node:path';
import type { StorageAvailability, StorageUsage, StorageVolume } from '@openwebprint/shared';
import { storedScanPages, type Store, type StoredJob } from './store.js';

const CACHE_MS = 60_000;
const LOW_BYTES = 512n * 1024n * 1024n;
const JOBS_PER_MODE = 1_000;
const MAX_FILES = 4_000;
const MAX_ROOTS = 64;
const IO_CONCURRENCY = 8;
const PROBE_TIMEOUT_MS = 2_000;

type Root = StorageVolume['paths'][number];
type Volume = { dev: bigint; free: bigint | null };
type File = { dev: bigint; ino: bigint; size: bigint };
interface StorageIO {
  device(path: string): Promise<bigint>;
  free(path: string): Promise<bigint>;
  file(path: string): Promise<File>;
}

const filesystem: StorageIO = {
  async device(path) {
    const info = await stat(path, { bigint: true });
    if (!info.isDirectory()) throw new Error('Not a directory');
    return info.dev;
  },
  async free(path) {
    const { bavail, bsize } = await statfs(path, { bigint: true });
    return bavail * bsize;
  },
  async file(path) {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile()) throw new Error('Not a regular document');
    return info;
  },
};

export function savedScanRoot(job: StoredJob) {
  return job.scanDirectory
    ? dirname(job.scanDirectory)
    : job.filePath
      ? dirname(job.filePath)
      : undefined;
}

async function batches<T>(items: Iterable<T>, visit: (item: T) => Promise<void>) {
  let batch: Promise<void>[] = [];
  for (const item of items) {
    batch.push(visit(item));
    if (batch.length === IO_CONCURRENCY) {
      await Promise.all(batch);
      batch = [];
    }
  }
  await Promise.all(batch);
}

type CachedUsage = { root: string; result: StorageUsage; until: number };
export class StorageMonitor {
  private cached?: CachedUsage;
  private pending?: Promise<CachedUsage>;
  private probes = new Map<string, Promise<Volume | null>>();
  constructor(
    private readonly store: Store,
    private readonly io: StorageIO = filesystem,
    private readonly now: () => number = Date.now,
  ) {}

  async summary(root: string): Promise<StorageUsage> {
    const previous = this.cached?.root === root ? this.cached : undefined;
    if (previous && previous.until > this.now()) return previous.result;

    // Share one scan across visits, even if the configured scan root changes during it.
    if (!this.pending) {
      this.pending = this.measure(root)
        .then((result) => (this.cached = { root, result, until: this.now() + CACHE_MS }))
        .finally(() => (this.pending = undefined));
    }
    if (previous) {
      // Show the last measurement while rechecking, not a second filesystem walk.
      void this.pending.catch(() => {});
      return { ...previous.result, stale: true };
    }
    const next = await this.pending;
    return next.root === root ? next.result : this.summary(root);
  }

  async availability(target: string): Promise<StorageAvailability> {
    // Publishing to an external scan folder still writes to the instance database.
    const probes = await Promise.all(
      [...new Set([this.store.directory, target])].map((path) => this.probe(path)),
    );
    if (probes.some((probe) => probe?.free != null && probe.free < LOW_BYTES)) return 'low';
    return probes.some((probe) => probe?.free == null) ? 'unavailable' : 'available';
  }

  private async device(path: string) {
    try {
      return { dev: await this.io.device(path), path };
    } catch (error) {
      // The built-in folder is created on first use. Never fall back for an external mount.
      if (
        path === join(this.store.directory, 'scans') &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        const parent = this.store.directory;
        return { dev: await this.io.device(parent), path: parent };
      }
      throw error;
    }
  }

  private async probe(path: string): Promise<Volume | null> {
    let pending = this.probes.get(path);
    if (!pending) {
      if (this.probes.size >= MAX_ROOTS) return null;
      pending = this.device(path)
        .then(async ({ dev, path }) => ({
          dev,
          free: await this.io.free(path).catch(() => null),
        }))
        .catch(() => null)
        .finally(() => this.probes.delete(path));
      this.probes.set(path, pending);
    }
    // A disconnected mount must not leave the job dialog waiting indefinitely.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<null>(
          (resolve) => (timeout = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS)),
        ),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async measure(root: string): Promise<StorageUsage> {
    const roots: Root[] = [{ path: this.store.directory, kind: 'data' }];
    if (root !== this.store.directory) roots.push({ path: root, kind: 'current-scan' });
    const rootPaths = new Set(roots.map(({ path }) => path));
    const files = new Set<string>();
    let volumesPartial = false;
    let documentsPartial = false;
    function addFile(value?: string) {
      if (!value) return;
      const path = normalize(value);
      if (files.has(path)) return;
      if (files.size < MAX_FILES) files.add(path);
      else documentsPartial = true;
    }

    for (const mode of ['hardware', 'demo'] as const) {
      const jobs = this.store.documentJobs(mode, JOBS_PER_MODE + 1);
      if (jobs.length > JOBS_PER_MODE) {
        documentsPartial = true;
        if (mode === 'hardware') volumesPartial = true;
      }
      for (const job of jobs.slice(0, JOBS_PER_MODE)) {
        const path = mode === 'hardware' && job.kind === 'scan' ? savedScanRoot(job) : undefined;
        if (path && !rootPaths.has(path)) {
          if (roots.length < MAX_ROOTS) {
            rootPaths.add(path);
            roots.push({ path, kind: 'previous-scan' });
          } else volumesPartial = true;
        }
        addFile(job.filePath);
        addFile(job.previewPath);
        for (const page of storedScanPages(job)) addFile(page.path);
        for (const page of job.scanRecovery?.pages ?? []) addFile(page.path);
      }
    }

    const groups = new Map<bigint, { volume: StorageVolume; candidates: string[] }>();
    const volumes: StorageVolume[] = [];
    // Resolve in bounded groups, but preserve deterministic order (data, current, previous).
    const locations = new Map<string, Awaited<ReturnType<StorageMonitor['device']>>>();
    await batches(roots, async ({ path }) => {
      try {
        locations.set(path, await this.device(path));
      } catch {
        // List an inaccessible root separately; a parent filesystem is not a substitute.
      }
    });
    for (const root of roots) {
      const location = locations.get(root.path);
      if (!location) {
        volumes.push({ paths: [root], freeBytes: null, low: false });
        continue;
      }
      let group = groups.get(location.dev);
      if (!group) {
        group = { volume: { paths: [], freeBytes: null, low: false }, candidates: [] };
        groups.set(location.dev, group);
        volumes.push(group.volume);
      }
      group.volume.paths.push(root);
      if (!group.candidates.includes(location.path)) group.candidates.push(location.path);
    }
    await batches(groups.values(), async ({ volume, candidates }) => {
      for (const path of candidates) {
        try {
          const free = await this.io.free(path);
          volume.freeBytes = Number(free);
          volume.low = free < LOW_BYTES;
          break;
        } catch {
          // A different accessible path to the same filesystem may still work.
        }
      }
    });

    let documentBytes = 0n;
    const seen = new Set<string>();
    await batches(files, async (path) => {
      try {
        const { dev, ino, size } = await this.io.file(path);
        const key = `${dev}:${ino}`;
        if (seen.has(key)) return;
        seen.add(key);
        documentBytes += size;
      } catch {
        documentsPartial = true;
      }
    });
    return {
      measuredAt: new Date(this.now()).toISOString(),
      stale: false,
      documentBytes: Number(documentBytes),
      documentsPartial,
      volumesPartial,
      volumes,
    };
  }
}
