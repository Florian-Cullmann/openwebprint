import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { decodePDFRawStream, degrees, PDFArray, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import sharp from 'sharp';
import type { Device, Job } from '@openwebprint/shared';
import { HardwareProvider } from '../src/providers/hardware.js';
import { fixture, multipart } from './helpers.js';

const printer: Device = {
  id: randomUUID(),
  name: 'Scaling fixture',
  kind: 'printer',
  address: 'cups://Scaling_fixture',
  target: 'Scaling_fixture',
  provider: 'cups',
  mode: 'hardware',
  status: 'unknown',
  location: '',
};
let f: Awaited<ReturnType<typeof fixture>> | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});
async function setup() {
  const submitted: Buffer[] = [];
  const run = vi.fn(async (_tool: string, args: string[]) => {
    submitted.push(await readFile(args.at(-1)!));
    return 'request id is Scaling_fixture-42 (1 file(s))';
  });
  const caps = {
    'printer-state': 'idle',
    'media-supported': 'iso_a4_210x297mm',
    'print-color-mode-supported': 'monochrome',
    'sides-supported': 'one-sided',
    'print-scaling-supported': ['auto', 'fit', 'none'],
  };
  const request = vi.fn().mockResolvedValue(caps);
  f = await fixture({
    mode: 'hardware',
    users: false,
    provider: new HardwareProvider('localhost:631', run, request),
  });
  f.store.putDevice(printer);
  const argumentsFor = (index: number) => run.mock.calls[index]?.[1].slice(0, -2);
  return { run, submitted, request, caps, argumentsFor };
}
async function pdf(customUnits = false) {
  const doc = await PDFDocument.create();
  doc.addPage([210, 144]);
  const page = doc.addPage([700.25, 222.5]);
  page.setRotation(degrees(90));
  page.setCropBox(10, 5, 650, 200);
  if (customUnits) page.node.set(PDFName.of('UserUnit'), doc.context.obj(2));
  return Buffer.from(await doc.save());
}
async function upload(data: Buffer, options: unknown = {}, mime = 'application/pdf') {
  const body = await multipart(data, mime, printer.id, options);
  return f!.app.inject({
    method: 'POST',
    url: '/api/print',
    headers: { ...f!.headers, 'content-type': body.contentType },
    payload: body.payload,
  });
}
function reprint(id: string, options: unknown) {
  return f!.app.inject({
    method: 'POST',
    url: `/api/jobs/${id}/print`,
    headers: f!.headers,
    payload: { deviceId: printer.id, options },
  });
}
async function preview(data: Buffer, mime: string) {
  const body = new FormData();
  body.set('file', new Blob([new Uint8Array(data)], { type: mime }), 'image');
  const req = new Request('http://localhost', { method: 'POST', body });
  return f!.app.inject({
    method: 'POST',
    url: '/api/documents/preview?scaling=actual-size',
    headers: { ...f!.headers, 'content-type': req.headers.get('content-type')! },
    payload: Buffer.from(await req.arrayBuffer()),
  });
}

it('uses one explicit CUPS scaling mode and preserves selected PDF boxes/rotation (stubbed transport)', async () => {
  const { argumentsFor, submitted, run } = await setup();
  const response = await upload(await pdf(), { scaling: 'actual-size', pageRanges: '2' });
  expect(response.statusCode, response.body).toBe(201);
  const job = response.json<Job>();
  expect(job.options).toMatchObject({ scaling: 'actual-size', pageRanges: '2' });
  expect(f!.service.job(job.id).options).toMatchObject({ scaling: 'actual-size' });
  expect(run).toHaveBeenCalledTimes(1);
  expect(argumentsFor(0)).toEqual(
    expect.arrayContaining(['print-scaling=none', 'number-up=1', 'ipp-attribute-fidelity=true']),
  );
  expect(argumentsFor(0)!.filter((arg) => /^(?:print-scaling|fit-to-page)/.test(arg))).toEqual([
    'print-scaling=none',
  ]);
  const doc = await PDFDocument.load(submitted[0]);
  expect(doc.getPageCount()).toBe(1);
  const page = doc.getPage(0);
  expect(page.getMediaBox()).toEqual({ x: 0, y: 0, width: 700.25, height: 222.5 });
  expect(page.getCropBox()).toEqual({ x: 10, y: 5, width: 650, height: 200 });
  expect(page.getRotation().angle).toBe(90);

  const again = await reprint(job.id, { scaling: 'actual-size' });
  expect(again.statusCode, again.body).toBe(201);
  expect(submitted[1]).toEqual(submitted[0]);
  const oldClient = await reprint(job.id, {});
  expect(oldClient.statusCode, oldClient.body).toBe(201);
  expect(oldClient.json<Job>().options).toMatchObject({ scaling: 'fit-to-page' });
  expect(argumentsFor(2)!.filter((arg) => /^(?:print-scaling|fit-to-page)/.test(arg))).toEqual([
    'print-scaling=fit',
  ]);
});

it('keeps the legacy fit flag and serializes old jobs without migrating them (stubbed transport)', async () => {
  const { argumentsFor, request, caps } = await setup();
  request.mockResolvedValue({ ...caps, 'print-scaling-supported': undefined });
  const response = await upload(await pdf());
  expect(response.statusCode, response.body).toBe(201);
  expect(argumentsFor(0)!.filter((arg) => /^(?:print-scaling|fit-to-page)/.test(arg))).toEqual([
    'fit-to-page',
  ]);
  const job = f!.service.job(response.json<Job>().id);
  if ('copies' in job.options) delete job.options.scaling;
  f!.store.putJob(job);
  const legacy = await f!.app.inject({ url: `/api/jobs/${job.id}`, headers: f!.headers });
  expect(legacy.statusCode).toBe(200);
  expect(legacy.json<Job>().options).toMatchObject({ scaling: 'fit-to-page' });
  expect(f!.service.job(job.id).options).not.toHaveProperty('scaling');
});

it('rejects invalid scaling and unadvertised actual size on both routes before storage or submission', async () => {
  const { run, request, caps } = await setup();
  const data = await pdf();
  const original = (await upload(data)).json<Job>();
  const files = await readdir(f!.service.filesDir);
  run.mockClear();
  for (const options of [{ scaling: 'none' }, { scaling: 100 }, { scaling: null }]) {
    expect((await upload(data, options)).statusCode).toBe(400);
    expect((await reprint(original.id, options)).statusCode).toBe(400);
  }
  // The live report, not any capabilities persisted with the device, gates the job.
  f!.store.putDevice({
    ...printer,
    capabilities: { color: false, media: ['iso_a4_210x297mm'], printScaling: ['actual-size'] },
  });
  for (const supported of [undefined, ['fit', 'auto']]) {
    request.mockResolvedValue({ ...caps, 'print-scaling-supported': supported });
    const options = { scaling: 'actual-size' };
    for (const res of [await upload(data, options), await reprint(original.id, options)]) {
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('print_actual_size_unsupported');
    }
  }
  expect(run).not.toHaveBeenCalled();
  expect(f!.store.jobs('hardware')).toHaveLength(1);
  expect(await readdir(f!.service.filesDir)).toEqual(files);
});

// Sharp writes a pHYs chunk by default. Replace it in our fixture to exercise
// unequal densities, unitless aspect ratios and missing metadata explicitly.
async function png(density?: [number, number, number]) {
  const buf = await image().png().toBuffer();
  const index = buf.indexOf('pHYs') - 4;
  if (!density) return Buffer.concat([buf.subarray(0, index), buf.subarray(index + 21)]);
  const [x, y, unit] = density;
  buf.writeUInt32BE(x, index + 8);
  buf.writeUInt32BE(y, index + 12);
  buf[index + 16] = unit;
  buf.writeUInt32BE(crc32(buf.subarray(index + 4, index + 17)), index + 17);
  return buf;
}
const image = () =>
  sharp({ create: { width: 1200, height: 600, channels: 3, background: '#0a72a3' } });

it.each([
  { mime: 'image/png', data: () => png([10_000, 20_000, 1]), width: 340.1575, height: 85.0394 },
  {
    mime: 'image/jpeg',
    data: () => image().withMetadata({ density: 300, orientation: 6 }).jpeg().toBuffer(),
    width: 144,
    height: 288,
  },
])(
  'normalizes $mime at its physical dimensions in the preview and the submitted PDF',
  async ({ mime, data, width, height }) => {
    const { submitted } = await setup();
    const input = await data();
    const res = await preview(input, mime);
    expect(res.statusCode).toBe(200);
    const printed = await upload(input, { scaling: 'actual-size' }, mime);
    expect(printed.statusCode, printed.body).toBe(201);
    for (const buffer of [res.rawPayload, submitted[0]]) {
      const doc = await PDFDocument.load(buffer);
      const page = doc.getPage(0);
      expect(page.getWidth()).toBeCloseTo(width);
      expect(page.getHeight()).toBeCloseTo(height);
      const contents = page.node.Contents() as PDFArray;
      const stream = contents.lookup(0, PDFRawStream);
      const draw = Buffer.from(decodePDFRawStream(stream).decode()).toString();
      const [drawWidth, drawHeight] = draw
        .match(/([\d.]+) 0 0 ([\d.]+) 0 0 cm/)!
        .slice(1)
        .map(Number);
      expect(drawWidth).toBeCloseTo(width);
      expect(drawHeight).toBeCloseTo(height);
    }
    // Legacy fitting still creates the original A4-with-padding image PDF.
    expect((await upload(input, {}, mime)).statusCode).toBe(201);
    expect((await PDFDocument.load(submitted[1])).getPage(0).getSize()).toEqual({
      width: 595.28,
      height: 841.89,
    });
  },
);

it('does not guess physical size for unitless or missing metadata, or fit unsupported custom PDF units', async () => {
  const { run } = await setup();
  for (const [mime, data] of [
    ['image/png', await png()],
    ['image/png', await png([10_000, 20_000, 0])],
    ['image/jpeg', await image().jpeg().toBuffer()],
  ] as const) {
    for (const res of [
      await preview(data, mime),
      await upload(data, { scaling: 'actual-size' }, mime),
    ]) {
      expect(res.statusCode).toBe(422);
      expect(res.json().code).toBe('print_image_physical_size_unavailable');
    }
  }
  const res = await upload(await pdf(true), { scaling: 'actual-size' });
  expect(res.statusCode).toBe(422);
  expect(res.json().code).toBe('print_pdf_custom_page_units');
  expect(run).not.toHaveBeenCalled();
  expect(await readdir(f!.service.filesDir)).toEqual([]);
});
