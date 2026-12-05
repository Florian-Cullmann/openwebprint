import { afterEach, expect, it, vi } from 'vitest';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fixture, multipart, pdf } from './helpers.js';
import type { Job } from '@openwebprint/shared';

vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});
const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const noSpace = () => Object.assign(new Error('private path: no space'), { code: 'ENOSPC' });
let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  vi.mocked(writeFile).mockReset();
  vi.restoreAllMocks();
  await f?.close();
});

async function submitPrint() {
  const printer = f.store.devices('demo').find((device) => device.kind === 'printer')!;
  const upload = await multipart(await pdf(), 'application/pdf', printer.id);
  return f.app.inject({
    method: 'POST',
    url: '/api/print',
    headers: { ...f.headers, 'content-type': upload.contentType },
    payload: upload.payload,
  });
}
async function scan(jobId?: string) {
  const scanner = f.store.devices('demo').find((device) => device.kind === 'scanner')!;
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/scans',
    headers: f.headers,
    payload: { deviceId: scanner.id, options: { resolution: 150 }, jobId },
  });
  expect(response.statusCode).toBe(202);
  const submitted = response.json<Job>();
  return vi.waitFor(() => {
    const job = f.service.job(submitted.id);
    expect(['failed', 'completed']).toContain(job.status);
    return job;
  });
}

it('returns 507 for a partial print PDF, cleans up and never sends it to the printer', async () => {
  f = await fixture();
  const provider = vi.spyOn(f.service.provider, 'print');
  vi.mocked(writeFile).mockImplementationOnce(async (path, _data, options) => {
    await fs.writeFile(path, 'partial', options);
    throw noSpace();
  });
  const result = await submitPrint();
  expect(result.statusCode).toBe(507);
  expect(result.json()).toMatchObject({ code: 'storage_full' });
  expect(result.body).not.toContain('private path');
  expect(provider).not.toHaveBeenCalled();
  expect(f.store.jobs('demo')).toEqual([]);
  expect(await readdir(f.service.filesDir)).toEqual([]);
});

it('preserves the previous scan when writing an updated PDF fails with ENOSPC', async () => {
  f = await fixture();
  const original = await scan();
  const originalPdf = await readFile(original.filePath!);
  vi.mocked(writeFile).mockImplementation(async (path, ...args) => {
    if (typeof path === 'string' && path.endsWith('/document.pdf')) {
      await fs.writeFile(path, 'partial', { mode: 0o600 });
      throw noSpace();
    }
    await fs.writeFile(path, ...args);
  });
  const next = await scan(original.id);
  expect(next).toMatchObject({
    status: 'completed',
    filePath: original.filePath,
    scanRevision: original.scanRevision,
    scanPages: original.scanPages,
  });
  expect(f.service.publicJob(next).errorMessages).toEqual([{ code: 'storage_full', params: {} }]);
  expect(await readFile(original.filePath!)).toEqual(originalPdf);
  expect(await readdir(next.scanRecovery!.directory)).toEqual(['page-1.png']);
});

it('reports SQLite-full scan finalization and reconciles without replacing the old revision', async () => {
  f = await fixture();
  const original = await scan();
  const put = f.store.putJob.bind(f.store);
  const failing = vi.spyOn(f.store, 'putJob').mockImplementation((job) => {
    if (job.status === 'completed')
      throw Object.assign(new Error('database or disk is full'), {
        code: 'ERR_SQLITE_ERROR',
        errcode: 13,
      });
    put(job);
  });
  const next = await scan(original.id);
  expect(f.service.publicJob(next).errorMessages).toEqual([{ code: 'storage_full', params: {} }]);
  expect(next.scanRevision).toBe(original.scanRevision);
  expect(f.store.job(next.id, 'demo')?.status).toBe('processing');
  failing.mockRestore();
  await f.service.tick();
  expect(f.store.job(next.id, 'demo')).toMatchObject({
    status: 'completed',
    scanRevision: original.scanRevision,
  });
});

it('does not present a post-submission SQLite-full error as a safe-to-retry print', async () => {
  f = await fixture();
  const provider = vi.spyOn(f.service.provider, 'print');
  const put = f.store.putJob.bind(f.store);
  const failing = vi.spyOn(f.store, 'putJob').mockImplementation((job) => {
    if (job.externalId) throw noSpace();
    put(job);
  });
  const result = await submitPrint();
  expect(result.statusCode).toBe(201);
  expect(result.json()).toMatchObject({
    status: 'unknown',
    errorMessages: [{ code: 'storage_full_after_print', params: {} }],
  });
  expect(provider).toHaveBeenCalledOnce();
  failing.mockRestore();
  await f.service.tick();
  expect(f.store.job(result.json().id, 'demo')?.externalId).toBeTruthy();
  expect(provider).toHaveBeenCalledOnce();
});
