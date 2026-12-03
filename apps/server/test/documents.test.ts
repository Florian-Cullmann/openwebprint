import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PDFDict, PDFDocument, PDFName, PDFNumber } from 'pdf-lib';
import sharp from 'sharp';
import { exportScanPages } from '../src/documents.js';
import type { StoredScanPage } from '../src/store.js';
import { imagePixels, pageImage, pngFile } from './pdf-images.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'owp-dimensions-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});
async function exportPage(source: Partial<StoredScanPage> = {}) {
  const pdfPath = join(directory, 'document.pdf');
  await exportScanPages(
    [{ id: 'page', rotation: 0, path: join(directory, 'page.png'), ...source }],
    pdfPath,
    join(directory, 'preview.png'),
  );
  return (await PDFDocument.load(await readFile(pdfPath))).getPage(0);
}

it.each([
  { paper: 'A5', widthMm: 148, heightMm: 210, resolution: 150 },
  { paper: 'A4', widthMm: 210, heightMm: 297, resolution: 300 },
  { paper: 'Letter', widthMm: 215.9, heightMm: 279.4, resolution: 600 },
])('exports $paper at its physical size at $resolution dpi (synthetic PNG)', async (size) => {
  const width = Math.round((size.widthMm * size.resolution) / 25.4);
  const height = Math.round((size.heightMm * size.resolution) / 25.4);
  await sharp({ create: { width, height, channels: 3, background: '#fff' } })
    .png()
    .toFile(join(directory, 'page.png'));
  const page = await exportPage({ resolution: size.resolution });
  expect(page.getWidth()).toBeCloseTo((width * 72) / size.resolution, 6);
  expect(page.getHeight()).toBeCloseTo((height * 72) / size.resolution, 6);
  expect((page.getWidth() * 25.4) / 72).toBeCloseTo(size.widthMm, 1);
  expect((page.getHeight() * 25.4) / 72).toBeCloseTo(size.heightMm, 1);
});

it('uses embedded DPI for legacy pages and prefers recorded acquisition DPI (synthetic A5 PNG)', async () => {
  await sharp({
    create: { width: 1748, height: 2480, channels: 3, background: '#fff' },
  })
    .withMetadata({ density: 300 })
    .png()
    .toFile(join(directory, 'page.png'));
  const legacy = await exportPage();
  expect((legacy.getWidth() * 25.4) / 72).toBeCloseTo(148, 1);
  expect((legacy.getHeight() * 25.4) / 72).toBeCloseTo(210, 1);
  const recorded = await exportPage({ resolution: 600 });
  expect(recorded.getWidth()).toBeCloseTo(legacy.getWidth() / 2, 6);
  expect(recorded.getHeight()).toBeCloseTo(legacy.getHeight() / 2, 6);
});

it.each([undefined, 0, -300, NaN, Infinity, 10_000])(
  'keeps the legacy A4 scale through crop and rotation when DPI is missing or invalid (%s)',
  async (resolution) => {
    await sharp({ create: { width: 120, height: 160, channels: 3, background: '#fff' } })
      .withMetadata({ density: 10_000 }) // Out-of-range image DPI must not override the fallback.
      .png()
      .toFile(join(directory, 'page.png'));
    const crop = { x: 10, y: 20, width: 60, height: 80 };
    const scale = Math.min(595.28 / 120, 841.89 / 160);
    const page = await exportPage({ resolution, crop, rotation: 90 });
    expect(page.getWidth()).toBeCloseTo(crop.width * scale, 6);
    expect(page.getHeight()).toBeCloseTo(crop.height * scale, 6);
    expect(page.getRotation().angle).toBe(90);
    expect(await sharp(join(directory, 'preview.png')).metadata()).toMatchObject({
      width: crop.height,
      height: crop.width,
    });
  },
);

function idat(png: Buffer) {
  const chunks: Buffer[] = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT')
      chunks.push(png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  return Buffer.concat(chunks);
}
function pattern(width: number, height: number, channels: number) {
  const pixels = Buffer.alloc(width * height * channels);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 7 + (i >> 5)) % 256;
  return pixels;
}

it.each([
  { kind: 'colour', channels: 3 as const, space: 'DeviceRGB', interpretation: 'srgb' as const },
  { kind: 'grey', channels: 1 as const, space: 'DeviceGray', interpretation: 'b-w' as const },
])('embeds stored $kind pages as is, without decoding them (synthetic PNG)', async (format) => {
  const pixels = pattern(97, 61, format.channels);
  const png = await sharp(pixels, { raw: { width: 97, height: 61, channels: format.channels } })
    .toColourspace(format.interpretation)
    .png()
    .toBuffer();
  await writeFile(join(directory, 'page.png'), png);
  const image = pageImage(await exportPage({ resolution: 300 }));
  expect(Buffer.from(image.contents)).toEqual(idat(png));
  expect(image.dict.lookup(PDFName.of('Filter'))).toBe(PDFName.of('FlateDecode'));
  expect(image.dict.lookup(PDFName.of('ColorSpace'))).toBe(PDFName.of(format.space));
  expect(await imagePixels(image)).toEqual(pixels);
});

it('embeds 1-bit line art directly with the PNG bit depth', async () => {
  const width = 21; // not a multiple of 8: rows end in padding bits
  const height = 9;
  const rows: Buffer[] = [];
  const expected = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + Math.ceil(width / 8)); // filter byte 0
    for (let x = 0; x < width; x++)
      if ((x + y) % 3) {
        row[1 + (x >> 3)] |= 0x80 >> (x & 7);
        expected[y * width + x] = 255;
      }
    rows.push(row);
  }
  await writeFile(
    join(directory, 'page.png'),
    pngFile(width, height, 1, 0, deflateSync(Buffer.concat(rows))),
  );
  const image = pageImage(await exportPage({ resolution: 300 }));
  expect(image.dict.lookup(PDFName.of('BitsPerComponent'), PDFNumber).asNumber()).toBe(1);
  expect(await imagePixels(image)).toEqual(expected);
});

it('keeps the pdf-lib conversion for PNGs with transparency', async () => {
  await sharp(pattern(40, 30, 4), { raw: { width: 40, height: 30, channels: 4 } })
    .png()
    .toFile(join(directory, 'page.png'));
  const embedded = pageImage(await exportPage({ resolution: 300 }));
  expect(embedded.dict.lookupMaybe(PDFName.of('DecodeParms'), PDFDict)).toBeUndefined();
  expect(embedded.dict.lookup(PDFName.of('Width'), PDFNumber).asNumber()).toBe(40);
  expect(embedded.dict.has(PDFName.of('SMask'))).toBe(true);
});

it('converts 16-bit pages to 8 bits before embedding them, as before', async () => {
  await sharp(new Uint16Array(40 * 30 * 3).fill(30_000), {
    raw: { width: 40, height: 30, channels: 3 },
  })
    .toColourspace('rgb16')
    .png()
    .toFile(join(directory, 'page.png'));
  expect((await sharp(join(directory, 'page.png')).metadata()).depth).toBe('ushort');
  const embedded = pageImage(await exportPage({ resolution: 300 }));
  expect(embedded.dict.lookup(PDFName.of('BitsPerComponent'), PDFNumber).asNumber()).toBe(8);
  expect(await imagePixels(embedded)).toEqual(Buffer.alloc(40 * 30 * 3, 117)); // 30000/65535
});

it('retains the legacy A4 fit when there is no image DPI metadata', async () => {
  await sharp({ create: { width: 120, height: 160, channels: 3, background: '#fff' } })
    .png()
    .toFile(join(directory, 'page.png'));
  const page = await exportPage();
  expect(page.getWidth()).toBeCloseTo(595.28, 6);
  expect(page.getHeight()).toBeCloseTo((160 * 595.28) / 120, 6);
});
