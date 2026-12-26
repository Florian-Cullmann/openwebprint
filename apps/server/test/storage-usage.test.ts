import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store, type StoredJob } from '../src/store.js';
import { StorageMonitor } from '../src/storage-usage.js';
import { fixture } from './helpers.js';

let store: Store | undefined;
afterEach(async () => {
  if (!store) return;
  store.close();
  await rm(store.directory, { recursive: true, force: true });
  store = undefined;
});
async function openStore() {
  return (store = new Store(await mkdtemp(join(tmpdir(), 'owp-storage-'))));
}
const gib = 1024n ** 3n;
function noEntry() {
  return Object.assign(new Error('Fixture mount is unavailable'), { code: 'ENOENT' });
}
function stored(mode: 'demo' | 'hardware', kind: 'print' | 'scan', fields: Partial<StoredJob>) {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    kind,
    status: 'completed',
    createdAt: now,
    updatedAt: now,
    title: 'Fixture',
    mode,
    hasFile: true,
    deviceId: randomUUID(),
    deviceName: 'Fixture',
    options: {},
    ...fields,
  } as StoredJob;
}

it('groups shared filesystems, includes retained old roots and marks unavailable documents', async () => {
  const store = await openStore();
  const data = store.directory;
  const current = '/storage/current';
  const previous = '/storage/old';
  const missing = '/storage/unmounted';
  const legacyImage = join(previous, 'image.png');
  store.putJob(stored('demo', 'print', { filePath: join(data, 'print.pdf') }));
  store.putJob(
    stored('hardware', 'scan', {
      filePath: join(previous, 'scan.pdf'),
      // Legacy previews also serve as original pages and are counted once.
      previewPath: legacyImage,
      scanRecovery: {
        revision: 'r1',
        directory: join(previous, 'recovery'),
        error: 'failed',
        pages: [{ id: 'p1', number: 1, rotation: 0, path: join(previous, 'recovery', 'page.png') }],
      },
    }),
  );
  store.putJob(
    stored('hardware', 'scan', {
      filePath: join(missing, 'work', 'document.pdf'),
      scanDirectory: join(missing, 'job.pages'),
      createdAt: '2999-01-01T00:00:00.000Z',
    }),
  );
  const free = vi.fn(async (path: string) => (path === previous ? 10n : gib));
  const file = vi.fn(async (path: string) => {
    if (path.startsWith(missing)) throw noEntry();
    if (path.startsWith(data)) return { dev: 1n, ino: 1n, size: 50n };
    // Two paths can reference the same inode on a filesystem.
    return { dev: 2n, ino: path.endsWith('.pdf') ? 1n : 2n, size: 100n };
  });
  const monitor = new StorageMonitor(store, {
    async device(path) {
      if (path === missing) throw noEntry();
      return path === previous ? 2n : 1n;
    },
    free,
    file,
  });
  expect(await monitor.summary(current)).toMatchObject({
    stale: false,
    documentBytes: 250,
    documentsPartial: true,
    volumesPartial: false,
    volumes: [
      {
        paths: [
          { path: data, kind: 'data' },
          { path: current, kind: 'current-scan' },
        ],
        freeBytes: Number(gib),
        low: false,
      },
      { paths: [{ path: missing, kind: 'previous-scan' }], freeBytes: null, low: false },
      { paths: [{ path: previous, kind: 'previous-scan' }], freeBytes: 10, low: true },
    ],
  });
  expect(free.mock.calls.map(([path]) => path)).toEqual([data, previous]);
  expect(file.mock.calls.filter(([path]) => path === legacyImage)).toHaveLength(1);
  expect(await monitor.availability(previous)).toBe('low');
  expect(await monitor.availability(missing)).toBe('unavailable');
  expect(await monitor.availability(current)).toBe('available');
});

it('bounds reference reads, shares refreshes, and remeasures after changing the scan root', async () => {
  const store = await openStore();
  const data = store.directory;
  const search = vi.spyOn(store, 'documentJobs');
  search.mockImplementation((mode, limit) =>
    mode === 'hardware' ? Array.from({ length: limit }, () => stored(mode, 'scan', {})) : [],
  );
  let timestamp = Date.UTC(2026, 9, 1);
  const device = vi.fn(async (path: string) => {
    if (path === join(data, 'scans')) throw noEntry();
    return 1n;
  });
  const free = vi.fn(async () => gib);
  const monitor = new StorageMonitor(
    store,
    {
      device,
      free,
      file: vi.fn(),
    },
    () => timestamp,
  );
  const root = join(data, 'scans');
  const [a, b] = await Promise.all([monitor.summary(root), monitor.summary(root)]);
  expect(a).toEqual(b);
  expect(a.volumes).toHaveLength(1);
  expect(a).toMatchObject({ documentsPartial: true, volumesPartial: true });
  expect(search).toHaveBeenCalledTimes(2);
  expect(search).toHaveBeenCalledWith('hardware', 1001);
  expect(free).toHaveBeenCalledTimes(1);
  expect(await monitor.summary(root)).toEqual(a);
  timestamp += 60_001;
  expect(await monitor.summary(root)).toEqual({ ...a, stale: true });
  const changed = await monitor.summary('/new-root');
  expect(changed.stale).toBe(false);
  expect(changed.measuredAt).not.toEqual(a.measuredAt);
  expect(changed.volumes[0].paths[1].path).toBe('/new-root');
  expect(search).toHaveBeenCalledTimes(6);
});

it('serves authenticated usage separately from snapshots and checks the actual write target', async () => {
  const f = await fixture({ mode: 'hardware' });
  try {
    expect((await f.app.inject('/api/storage/usage')).statusCode).toBe(401);
    const get = (url: string) => f.app.inject({ url, headers: f.headers });
    const usage = await get('/api/storage/usage');
    expect(usage.statusCode).toBe(200);
    expect(usage.json()).toMatchObject({ stale: false, documentBytes: 0, volumesPartial: false });
    expect((await get('/api/snapshot')).json()).not.toHaveProperty('storage');
    const original = join(f.dataDir, 'old');
    await mkdir(original);
    const retained = stored('hardware', 'scan', {
      scanDirectory: join(original, 's.pages'),
      filePath: join(original, 'document.pdf'),
    });
    f.store.putJob(retained);
    const root = join(f.dataDir, 'new');
    const changed = await f.app.inject({
      method: 'PUT',
      url: '/api/storage',
      headers: f.headers,
      payload: { path: root },
    });
    expect(changed.statusCode).toBe(200);
    const newRoot = changed.json().scanRoot;
    const availability = vi.spyOn(f.workspace.storage, 'availability').mockResolvedValue('low');
    const scan = '/api/storage/availability?operation=scan';
    expect((await get(scan)).json()).toEqual({ status: 'low' });
    expect(availability).toHaveBeenLastCalledWith(newRoot);
    expect((await get(scan + '&jobId=' + retained.id)).json()).toEqual({ status: 'low' });
    expect(availability).toHaveBeenLastCalledWith(original);
    expect((await get('/api/storage/availability?operation=print')).json()).toEqual({
      status: 'low',
    });
    expect(availability).toHaveBeenLastCalledWith(f.service.filesDir);
    expect((await get('/api/storage/usage')).json().volumes[0].paths).toContainEqual({
      path: newRoot,
      kind: 'current-scan',
    });
  } finally {
    await f.close();
  }
});
