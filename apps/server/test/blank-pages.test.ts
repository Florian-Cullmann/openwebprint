import { afterEach, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import type { BlankPageCheck, Job, ScanPage } from '@openwebprint/shared';
import { fixture } from './helpers.js';
import { blankScanId, seedBlankScan } from './blank-page-fixture.js';
import * as documents from '../src/documents.js';

let f: Awaited<ReturnType<typeof fixture>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await f?.close();
  f = undefined;
});

const checkUrl = (revision: string, offset = 0) =>
  `/api/scans/${blankScanId}/blank-pages?${new URLSearchParams({ revision, offset: String(offset) })}`;
function check(revision: string, offset = 0) {
  return f!.app.inject({ url: checkUrl(revision, offset), headers: f!.headers });
}
function edit(revision: string, pages: ScanPage[]) {
  return f!.app.inject({
    method: 'POST',
    url: `/api/scans/${blankScanId}/pages`,
    headers: f!.headers,
    payload: { revision, pages },
  });
}

it('suggests blank and noisy pages, distinguishes faint marks by sensitivity, and leaves original files intact', async () => {
  f = await fixture();
  const scan = await seedBlankScan(f.store);
  const originals = [scan.filePath!, ...scan.scanPages!.map((page) => page.path)];
  const previous = await Promise.all(originals.map((path) => readFile(path)));
  expect((await f.app.inject({ url: checkUrl('initial') })).statusCode).toBe(401);
  expect((await check('initial', 100)).statusCode).toBe(400);
  const first = await check('initial');
  const second = await check('initial', 4);
  expect(first.statusCode).toBe(200);
  expect(second.statusCode).toBe(200);
  const checked = [...first.json<BlankPageCheck[]>(), ...second.json<BlankPageCheck[]>()];
  expect(checked).toEqual(
    [null, 'low', null, 'standard', null, 'high', null].map((suggestedAt, index) => ({
      id: scan.scanPages![index].id,
      suggestedAt,
    })),
  );
  expect(f.service.job(scan.id)).toEqual(scan);
  expect(await Promise.all(originals.map((path) => readFile(path)))).toEqual(previous);
});

it('respects crop and rotation, rejects stale previews and removal, and keeps one or more pages', async () => {
  f = await fixture();
  const scan = await seedBlankScan(f.store, 3);
  const pages = f.service.publicJob(scan).pages!;
  const crop = { x: 150, y: 120, width: 100, height: 200 };
  const response = await edit('initial', [{ ...pages[0], crop, rotation: 90 }, ...pages.slice(1)]);
  expect(response.statusCode).toBe(200);
  const revision = response.json<Job>().scanRevision!;
  expect((await check('initial')).statusCode).toBe(409);
  expect((await check(revision)).json<BlankPageCheck[]>()[0]).toEqual({
    id: pages[0].id,
    suggestedAt: 'low',
  });
  const previewUrl = `/api/scans/${scan.id}/pages/${pages[0].id}?rendered=1&revision=`;
  const preview = await f.app.inject({ url: previewUrl + revision, headers: f.headers });
  expect(preview.statusCode).toBe(200);
  expect(await sharp(preview.rawPayload).metadata()).toMatchObject({ width: 200, height: 100 });
  expect((await f.app.inject({ url: previewUrl + 'initial', headers: f.headers })).statusCode).toBe(
    409,
  );
  expect((await edit('initial', pages.slice(2))).statusCode).toBe(409);
  expect((await edit(revision, [])).statusCode).toBe(400);
  const removed = await edit(revision, pages.slice(2));
  expect(removed.statusCode).toBe(200);
  expect(removed.json<Job>().pages).toEqual(pages.slice(2));
  const file = f.service.job(scan.id).filePath!;
  expect((await PDFDocument.load(await readFile(file))).getPageCount()).toBe(1);
});

it('discards an in-flight batch across concurrent edits and rejects expired checks and removals', async () => {
  f = await fixture();
  const scan = await seedBlankScan(f.store, 3);
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.spyOn(documents, 'checkBlankPage').mockImplementationOnce(async () => {
    entered();
    await gate;
    return 'low';
  });
  const pending = check('initial');
  try {
    await started;
    expect((await check('initial')).statusCode).toBe(429);
    const changed = await edit('initial', f.service.publicJob(scan).pages!.slice(1));
    expect(changed.statusCode).toBe(200);
  } finally {
    release();
  }
  expect((await pending).statusCode).toBe(409);
  const latest = f.service.job(scan.id);
  f.store.putJob({ ...latest, createdAt: new Date(0).toISOString() });
  expect((await check(latest.scanRevision!)).statusCode).toBe(410);
  expect(
    (await edit(latest.scanRevision!, f.service.publicJob(latest).pages!.slice(1))).statusCode,
  ).toBe(410);
});

it('stops after the current page when a browser disconnects and allows another check', async () => {
  f = await fixture();
  await seedBlankScan(f.store, 4);
  const origin = await f.app.listen({ host: '127.0.0.1', port: 0 });
  let entered!: () => void;
  let disconnected!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const stopped = new Promise<void>((resolve) => {
    disconnected = resolve;
  });
  const analyzer = vi
    .spyOn(documents, 'checkBlankPage')
    .mockImplementationOnce(async (_page, signal) => {
      entered();
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      disconnected();
      signal.throwIfAborted();
      return 'low';
    });
  const controller = new AbortController();
  const request = fetch(origin + checkUrl('initial'), {
    headers: f.headers,
    signal: controller.signal,
  });
  await started;
  controller.abort();
  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  await stopped;
  expect(analyzer).toHaveBeenCalledTimes(1);
  expect((await check('initial')).statusCode).toBe(200);
});
