import { access, readFile } from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { MAX_SCAN_PAGES, type Job } from '@openwebprint/shared';
import { fixture } from './helpers.js';
import { ManualDuplexScanner } from './manual-duplex-fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
afterEach(async () => {
  await f?.close();
});
const options = { resolution: 150, color: 'Gray', source: 'ADF', batch: true };
const pairing = { rotation: 90, reverse: false, acceptUnmatched: false };
const state = (id: string) => f.service.publicJob(f.service.job(id));
const post = (url: string, payload: Record<string, unknown>) =>
  f.app.inject({ method: 'POST', url, headers: f.headers, payload });
async function fronts(jobId?: string) {
  const deviceId = f.store.devices('demo').find((d) => d.kind === 'scanner')!.id;
  const response = await post('/api/scans', { deviceId, options, jobId, manualDuplex: true });
  expect(response.statusCode, response.body).toBe(202);
  await f.service.close();
  return state(response.json<Job>().id);
}
function backs(job: Job) {
  return post(`/api/scans/${job.id}/backs`, { revision: job.recovery!.revision });
}
function resolve(job: Job, action: string, settings?: typeof pairing) {
  return post(`/api/scans/${job.id}/recovery`, {
    revision: job.recovery!.revision,
    action,
    pairing: settings,
  });
}
async function pdf(id: string) {
  return readFile(f.service.job(id).filePath!);
}

it.each([false, true])(
  'saves the reviewed pairs in order (reverse=%s) and rotates only backs',
  async (reverse) => {
    const scanner = new ManualDuplexScanner([
      { side: 'Front', sheets: [1, 2] },
      { side: 'Back', sheets: reverse ? [2, 1] : [1, 2] },
    ]);
    f = await fixture({ provider: scanner });
    const first = await fronts();
    expect(first).toMatchObject({
      status: 'awaiting-review',
      hasFile: false,
      recovery: { manualDuplex: { frontCount: 2 } },
    });
    expect((await backs(first)).statusCode).toBe(202);
    await f.service.close();
    const review = state(first.id);
    expect((await resolve(first, 'keep', pairing)).statusCode).toBe(409);
    expect((await resolve(review, 'keep')).statusCode).toBe(409);
    const previewUrl = `/api/scans/${first.id}/draft/${review.recovery!.manualDuplex!.pageIds[0]}?revision=${review.recovery!.revision}`;
    expect((await f.app.inject({ url: previewUrl })).statusCode).toBe(401);
    expect(
      (await f.app.inject({ url: previewUrl, headers: f.headers })).headers['content-type'],
    ).toBe('image/png');
    expect((await resolve(review, 'keep', { ...pairing, reverse })).statusCode).toBe(200);
    const result = await PDFDocument.load(await pdf(first.id));
    expect(
      result.getPages().map((p) => [Math.round((p.getWidth() * 150) / 72), p.getRotation().angle]),
    ).toEqual([
      [301, 0],
      [401, 90],
      [302, 0],
      [402, 90],
    ]);
    expect((await f.app.inject({ url: previewUrl, headers: f.headers })).statusCode).toBe(404);
    expect(scanner.calls.map((c) => c.limit)).toEqual([50, 98]);
    for (const call of scanner.calls)
      expect(call.options).toMatchObject({ singleSided: true, source: 'ADF', batch: true });
  },
);

it.each([
  { fronts: [1, 2], backs: [1] },
  { fronts: [1], backs: [1, 2] },
])('requires explicit acceptance of unmatched pages, preserving every original', async (shape) => {
  f = await fixture({
    provider: new ManualDuplexScanner([
      { side: 'Front', sheets: shape.fronts },
      { side: 'Back', sheets: shape.backs, outcome: 'jam' },
    ]),
  });
  const first = await fronts();
  await backs(first);
  await f.service.close();
  const review = state(first.id);
  expect(review.error).toBeTruthy();
  expect((await resolve(review, 'keep', pairing)).statusCode).toBe(409);
  expect(state(first.id).hasFile).toBe(false);
  const saved = await resolve(review, 'keep', { ...pairing, reverse: true, acceptUnmatched: true });
  expect(saved.statusCode, saved.body).toBe(200);
  const ids = review.recovery!.manualDuplex!.pageIds;
  expect(saved.json<Job>().pages!.map((p) => p.id)).toEqual([ids[0], ids[2], ids[1]]);
  expect((await PDFDocument.load(await pdf(first.id))).getPageCount()).toBe(3);
});

it.each(['jam', 'wait-for-cancel'] as const)(
  'keeps the previous PDF and first pass after second-pass %s and a restart',
  async (outcome) => {
    const scanner = new ManualDuplexScanner([
      { side: 'Front', sheets: [9] },
      { side: 'Front', sheets: [1, 2] },
      { side: 'Back', sheets: outcome === 'jam' ? [] : [1], outcome },
    ]);
    f = await fixture({ provider: scanner });
    const deviceId = f.store.devices('demo').find((d) => d.kind === 'scanner')!.id;
    const saved = f.service.scan(deviceId, options);
    await f.service.close();
    const before = state(saved.id);
    const originalPdf = await pdf(saved.id);
    const first = await fronts(saved.id);
    expect(await pdf(saved.id)).toEqual(originalPdf);
    await backs(first);
    if (outcome === 'wait-for-cancel') {
      await scanner.waiting;
      expect((await resolve(first, 'discard')).statusCode).toBe(409);
      await f.service.cancel(saved.id);
    }
    await f.service.close();
    expect(state(saved.id)).toMatchObject({
      status: 'awaiting-review',
      recovery: { manualDuplex: first.recovery!.manualDuplex },
      pages: before.pages,
      scanRevision: before.scanRevision,
    });
    expect(await pdf(saved.id)).toEqual(originalPdf);
    const dataDir = f.dataDir;
    await f.close(false);
    f = await fixture({
      dataDir,
      provider: new ManualDuplexScanner([{ side: 'Back', sheets: [1, 2] }]),
    });
    await backs(state(saved.id));
    await f.service.close();
    const savedPairs = await resolve(state(saved.id), 'keep', pairing);
    expect(savedPairs.json<Job>().pages).toHaveLength(5);
    expect(savedPairs.json<Job>().pages![0]).toEqual(before.pages![0]);
  },
);

it('retries just the backs and removes the private draft on expiry', async () => {
  f = await fixture({
    provider: new ManualDuplexScanner([
      { side: 'Front', sheets: [1, 2] },
      { side: 'Back', sheets: [1], outcome: 'jam' },
      { side: 'Back', sheets: [1, 2] },
    ]),
  });
  const first = await fronts();
  await backs(first);
  await f.service.close();
  const partial = state(first.id);
  const oldBack = f.service.job(first.id).scanRecovery!.pages.at(-1)!.path;
  expect((await resolve(partial, 'discard-backs')).statusCode).toBe(200);
  await expect(access(oldBack)).rejects.toThrow();
  expect(state(first.id).recovery!.manualDuplex!.pageIds).toEqual(
    first.recovery!.manualDuplex!.pageIds,
  );
  await backs(state(first.id));
  await f.service.close();
  const ready = state(first.id);
  const stored = f.service.job(first.id);
  stored.createdAt = '2000-01-01T00:00:00Z';
  f.store.putJob(stored);
  expect((await resolve(ready, 'keep', pairing)).statusCode).toBe(410);
  expect(state(first.id).recovery).toBeUndefined();
  await f.service.expireFiles();
  await expect(access(stored.scanRecovery!.directory)).rejects.toThrow();
  expect(state(first.id).status).toBe('canceled');
});

it('requires a simplex feeder and reserves room for backs within the remaining page limit', async () => {
  const scanner = new ManualDuplexScanner([{ side: 'Front', sheets: [1] }]);
  f = await fixture({ provider: scanner });
  const deviceId = f.store.devices('demo').find((d) => d.kind === 'scanner')!.id;
  for (const update of [
    { source: 'ADF Duplex' },
    { source: 'Flatbed' },
    { duplex: true },
    { batch: false },
  ])
    expect(
      (
        await post('/api/scans', {
          deviceId,
          options: { ...options, ...update },
          manualDuplex: true,
        })
      ).statusCode,
    ).toBe(400);
  const id = f.service.scan(deviceId, options).id;
  await f.service.close();
  const stored = f.service.job(id);
  stored.scanPages = Array(MAX_SCAN_PAGES - 1).fill(stored.scanPages![0]);
  f.store.putJob(stored);
  expect(
    (await post('/api/scans', { deviceId, jobId: id, options, manualDuplex: true })).statusCode,
  ).toBe(400);
  expect(scanner.calls).toHaveLength(1);
});

it('accepts a failed back pass with no pages only after explicitly keeping the unmatched fronts', async () => {
  f = await fixture({
    provider: new ManualDuplexScanner([
      { side: 'Front', sheets: [1, 2] },
      { side: 'Back', sheets: [], outcome: 'jam' },
    ]),
  });
  const first = await fronts();
  await backs(first);
  await f.service.close();
  const draft = state(first.id);
  expect((await backs(first)).statusCode).toBe(409);
  expect((await resolve(draft, 'keep', pairing)).statusCode).toBe(409);
  expect((await resolve(draft, 'keep', { ...pairing, acceptUnmatched: true })).statusCode).toBe(
    200,
  );
  expect((await PDFDocument.load(await pdf(first.id))).getPageCount()).toBe(2);
});

it.each(['discard', 'delete'])(
  'cleans both pass directories on %s and keeps the original PDF on discard',
  async (action) => {
    const scanner = new ManualDuplexScanner([
      { side: 'Front', sheets: [9] },
      { side: 'Front', sheets: [1] },
      { side: 'Back', sheets: [1] },
    ]);
    f = await fixture({ provider: scanner });
    const deviceId = f.store.devices('demo').find((d) => d.kind === 'scanner')!.id;
    const id = f.service.scan(deviceId, options).id;
    await f.service.close();
    const original = await pdf(id);
    const first = await fronts(id);
    await backs(first);
    await f.service.close();
    const directory = f.service.job(id).scanRecovery!.directory;
    if (action === 'delete') await f.service.deleteJob(id);
    else {
      expect((await resolve(state(id), 'discard')).statusCode).toBe(200);
      expect(await pdf(id)).toEqual(original);
      expect(state(id)).toMatchObject({ status: 'completed', hasFile: true });
    }
    await expect(access(directory)).rejects.toThrow();
  },
);
