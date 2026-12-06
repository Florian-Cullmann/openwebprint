import {
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  concatTransformationMatrix,
  degrees,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
  type PDFPage,
} from 'pdf-lib';
import sharp from 'sharp';
import { readFile, lstat, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import type { StoredScanPage } from './store.js';
import { AppError, storageError } from './errors.js';
import {
  blankPageSensitivities,
  MAX_SCAN_PIXELS,
  SCAN_SIZE_ERROR,
  resolvePrintPages,
  type PrintOptions,
  type PrintScaling,
} from '@openwebprint/shared';

export const MAX_UPLOAD = 25 * 1024 * 1024;
export const SCAN_THUMBNAIL_SIZE = 512;

export async function selectPrintPages(buffer: Buffer, options: PrintOptions): Promise<Buffer> {
  const source = await PDFDocument.load(buffer, { updateMetadata: false });
  let pages: number[];
  try {
    pages = resolvePrintPages(source.getPageCount(), options);
  } catch (error) {
    throw new AppError(400, (error as Error).message);
  }
  if (options.scaling === 'actual-size') {
    for (const number of pages) {
      // CUPS PDF filters don't consistently honor non-default PDF user units.
      const unit = source.context.lookup(
        source.getPage(number - 1).node.get(PDFName.of('UserUnit')),
      );
      if (unit !== undefined && (!(unit instanceof PDFNumber) || unit.asNumber() !== 1))
        throw new AppError(
          422,
          'Actual size is unavailable for PDFs with custom page units. Use a standard PDF or choose Fit to page.',
        );
    }
  }
  // Preserve the original bytes for all-page submissions, including saved large scans.
  if (pages.length === source.getPageCount()) return buffer;
  const selected = await PDFDocument.create();
  for (const page of await selected.copyPages(
    source,
    pages.map((page) => page - 1),
  ))
    selected.addPage(page);
  return Buffer.from(await selected.save());
}

export async function normalizeDocument(
  buffer: Buffer,
  claimedType: string,
  scaling?: PrintScaling,
): Promise<Buffer> {
  if (buffer.length === 0 || buffer.length > MAX_UPLOAD)
    throw new AppError(413, 'The file must be between 1 byte and 25 MB.');
  if (buffer.subarray(0, 5).toString() === '%PDF-') {
    if (claimedType !== 'application/pdf')
      throw new AppError(415, 'The file type does not match its contents.');
    try {
      const source = await PDFDocument.load(buffer, { updateMetadata: false });
      if (source.isEncrypted || source.getPageCount() === 0 || source.getPageCount() > 500)
        throw new Error('Unsupported PDF');
      // Copy only pages: do not carry document-level scripts, attachments or open actions.
      source.getForm().flatten({ updateFieldAppearances: false });
      const clean = await PDFDocument.create();
      const pages = await clean.copyPages(source, source.getPageIndices());
      pages.forEach((page) => {
        page.node.delete(clean.context.obj('Annots'));
        page.node.delete(clean.context.obj('AA'));
        clean.addPage(page);
      });
      return Buffer.from(await clean.save());
    } catch {
      throw new AppError(
        422,
        'The PDF is damaged, encrypted, has unsupported form fields or exceeds 500 pages.',
      );
    }
  }
  const png = buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if ((!png && !jpeg) || claimedType !== (png ? 'image/png' : 'image/jpeg'))
    throw new AppError(415, 'Only valid PDF, PNG and JPEG files are allowed.');
  try {
    const input = sharp(buffer, { limitInputPixels: 40_000_000 });
    const metadata = scaling === 'actual-size' ? await input.metadata() : undefined;
    const { data: image, info } = await input
      .rotate()
      .flatten({ background: '#fff' })
      .png()
      .toBuffer({ resolveWithObject: true });
    if (!metadata) return await imageToPdf(image);
    // PNG's pHYs is authoritative. For JPEG, libvips reads JFIF/EXIF density
    // and writes both axes to the intermediate PNG. Without an explicit unit,
    // a decoder default or a pixel aspect ratio is not a physical resolution.
    const density = png
      ? pngPixelsPerMetre(buffer)
      : metadata.resolutionUnit && metadata.density
        ? pngPixelsPerMetre(image)
        : undefined;
    if (density) {
      // Auto-orient rotates the pixels but does not rotate libvips' density fields.
      const [x, y] = (metadata.orientation ?? 1) >= 5 ? [density[1], density[0]] : density;
      const inchesPerMetre = 1000 / 25.4;
      const width = (info.width * 72 * inchesPerMetre) / x;
      const height = (info.height * 72 * inchesPerMetre) / y;
      // Do not emit pages outside the PDF page-size limit without custom UserUnit.
      if (width >= 3 && height >= 3 && width <= 14_400 && height <= 14_400)
        return await imageToPdf(image, [width, height]);
    }
  } catch {
    throw new AppError(422, 'The image is damaged or exceeds 40 megapixels.');
  }
  throw new AppError(
    422,
    'This image does not have a usable physical size. Use a PDF or choose Fit to page.',
  );
}
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
function pngPixelsPerMetre(png: Buffer): [number, number] | undefined {
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > png.length) return;
    const type = png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT' || type === 'IEND') return;
    if (type === 'pHYs') {
      if (
        length !== 9 ||
        png[offset + 16] !== 1 ||
        crc32(png.subarray(offset + 4, end - 4)) !== png.readUInt32BE(end - 4)
      )
        return;
      const x = png.readUInt32BE(offset + 8);
      const y = png.readUInt32BE(offset + 12);
      if (x > 0 && y > 0) return [x, y];
      return;
    }
    offset = end;
  }
}
interface EmbeddedImage {
  width: number;
  height: number;
  draw(page: PDFPage, x: number, y: number, width: number, height: number): void;
}
// PDF accepts PNG image data as is: IDAT is a zlib stream with PNG row
// filters, which FlateDecode with Predictor 15 reverses. Embedding it this way
// neither decodes nor recompresses the image. pdf-lib's embedPng does both in
// JavaScript and keeps the pixels until save, about 20 MB per 200 dpi colour
// page, which exhausts small servers on feeder batches.
function pngData(png: Buffer) {
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return;
  if (png.toString('ascii', 12, 16) !== 'IHDR') return;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const [bitDepth, colorType, , , interlace] = png.subarray(24, 29);
  const rgb = colorType === 2 && bitDepth === 8;
  const grey = colorType === 0 && [1, 2, 4, 8].includes(bitDepth);
  // Alpha, palettes, 16-bit and interlaced images keep the pdf-lib path.
  if (!width || !height || interlace !== 0 || (!grey && !rgb)) return;
  const chunks: Buffer[] = [];
  let offset = 8;
  for (;;) {
    if (offset + 12 > png.length) return;
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + length > png.length) return;
    // A colour key is transparency, which DeviceGray/DeviceRGB cannot express.
    if (type === 'tRNS') return;
    if (type === 'IDAT') chunks.push(png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
    if (type === 'IEND') break;
  }
  if (!chunks.length) return;
  return { width, height, bitDepth, colors: rgb ? 3 : 1, chunks };
}
function directPng(pdf: PDFDocument, png: Buffer): EmbeddedImage | undefined {
  const parsed = pngData(png);
  if (!parsed) return;
  const { width, height, bitDepth, colors, chunks } = parsed;
  const image = pdf.context.register(
    PDFRawStream.of(
      pdf.context.obj({
        Type: 'XObject',
        Subtype: 'Image',
        Width: width,
        Height: height,
        ColorSpace: colors === 3 ? 'DeviceRGB' : 'DeviceGray',
        BitsPerComponent: bitDepth,
        Filter: 'FlateDecode',
        DecodeParms: { Predictor: 15, Colors: colors, BitsPerComponent: bitDepth, Columns: width },
      }),
      Buffer.concat(chunks),
    ),
  );
  return {
    width,
    height,
    draw(page, x, y, drawWidth, drawHeight) {
      const name = page.node.newXObject('Image', image);
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(drawWidth, 0, 0, drawHeight, x, y),
        drawObject(name),
        popGraphicsState(),
      );
    },
  };
}
async function embedPng(pdf: PDFDocument, png: Buffer): Promise<EmbeddedImage> {
  const direct = directPng(pdf, png);
  if (direct) return direct;
  const image = await pdf.embedPng(png);
  return {
    width: image.width,
    height: image.height,
    draw: (page, x, y, width, height) => page.drawImage(image, { x, y, width, height }),
  };
}
async function imageToPdf(image: Buffer, actualSize?: [number, number]): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const png = await embedPng(pdf, image);
  if (actualSize) {
    png.draw(pdf.addPage(actualSize), 0, 0, ...actualSize);
    return Buffer.from(await pdf.save());
  }
  const page = pdf.addPage([595.28, 841.89]);
  const scale = Math.min(555.28 / png.width, 801.89 / png.height);
  const width = png.width * scale;
  const height = png.height * scale;
  png.draw(page, (595.28 - width) / 2, (841.89 - height) / 2, width, height);
  return Buffer.from(await pdf.save());
}
// Export never rotates pixels (rotation is a page attribute), so an uncropped
// page can use its stored PNG as is, without decoding its pixels.
async function storedScanPage(source: StoredScanPage) {
  if (source.crop) return;
  try {
    const image = await readFile(source.path);
    if (!pngData(image)) return;
    const { width, height, density } = await sharp(image).metadata();
    if (!width || !height) return;
    if (width * height > MAX_SCAN_PIXELS) throw new AppError(422, SCAN_SIZE_ERROR);
    return {
      image,
      originalWidth: width,
      originalHeight: height,
      resolution: validResolution(source.resolution) ?? validResolution(density),
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    // renderScanPage reports unreadable pages with its usual errors.
  }
}
export async function exportScanPages(
  pages: StoredScanPage[],
  pdfPath: string,
  previewPath: string,
) {
  try {
    const pdf = await PDFDocument.create();
    for (const [index, source] of pages.entries()) {
      const { image, originalWidth, originalHeight, resolution } =
        (await storedScanPage(source)) ?? (await renderScanPage(source, false));
      const png = await embedPng(pdf, image);
      // PDF points are 1/72 inch. Unknown legacy DPI retains the old A4 fit;
      // never infer it from job options, which may describe a later append.
      const scale = resolution
        ? 72 / resolution
        : Math.min(595.28 / originalWidth, 841.89 / originalHeight);
      const width = png.width * scale;
      const height = png.height * scale;
      const page = pdf.addPage([width, height]);
      png.draw(page, 0, 0, width, height);
      page.setRotation(degrees(source.rotation));
      if (index === 0) {
        const preview = await sharp(image, { limitInputPixels: MAX_SCAN_PIXELS })
          .rotate(source.rotation)
          .resize({
            width: SCAN_THUMBNAIL_SIZE,
            height: SCAN_THUMBNAIL_SIZE,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .png()
          .toBuffer();
        await writeFile(previewPath, preview, { mode: 0o600 });
      }
    }
    await writeFile(pdfPath, await pdf.save(), { mode: 0o600 });
  } catch (error) {
    const knownError = storageError(error) ?? scanDecodeError(error);
    if (knownError) throw knownError;
    throw new AppError(
      422,
      'The scanned pages could not be converted to PDF. Check scan storage and try again.',
    );
  }
}

function validResolution(value: number | undefined) {
  return value !== undefined && Number.isFinite(value) && value >= 1 && value <= 9600
    ? value
    : undefined;
}

function scanDecodeError(error: unknown) {
  if (error instanceof AppError) return error;
  if (error instanceof Error && /exceeds pixel limit/i.test(error.message))
    return new AppError(422, SCAN_SIZE_ERROR);
}

async function scanPageInput(source: StoredScanPage) {
  const pipeline = sharp(source.path, { limitInputPixels: MAX_SCAN_PIXELS });
  const { width, height, density } = await pipeline.metadata();
  if (!width || !height) throw new Error('Missing image dimensions');
  if (source.crop) {
    const crop = source.crop;
    if (
      !Object.values(crop).every(Number.isSafeInteger) ||
      crop.x < 0 ||
      crop.y < 0 ||
      crop.width <= 0 ||
      crop.height <= 0 ||
      crop.x + crop.width > width ||
      crop.y + crop.height > height
    )
      throw new AppError(400, 'The crop must be a non-empty rectangle within the original page.');
    pipeline.extract({ left: crop.x, top: crop.y, width: crop.width, height: crop.height });
  }
  return { pipeline, width, height, density };
}

export async function renderScanPage(source: StoredScanPage, rotate = true, thumbnail = false) {
  try {
    const { pipeline, width, height, density } = await scanPageInput(source);
    let image: Buffer;
    if (thumbnail) {
      // Sharp can move rotation before extraction when resizing in the same
      // pipeline. Finish crop/resize first, then rotate only the small bitmap.
      const { data, info } = await pipeline
        .resize({
          width: SCAN_THUMBNAIL_SIZE,
          height: SCAN_THUMBNAIL_SIZE,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .raw()
        .toBuffer({ resolveWithObject: true });
      image = await sharp(data, { raw: info })
        .rotate(rotate ? source.rotation : 0)
        .png()
        .toBuffer();
    } else {
      image = await pipeline
        .rotate(rotate ? source.rotation : 0)
        .png()
        .toBuffer();
    }
    return {
      image,
      originalWidth: width,
      originalHeight: height,
      resolution: validResolution(source.resolution) ?? validResolution(density),
    };
  } catch (error) {
    const knownError = scanDecodeError(error);
    if (knownError) throw knownError;
    throw new AppError(
      422,
      'The scanned pages could not be converted to PDF. Check scan storage and try again.',
    );
  }
}

// Cap output to 2.56 MP and preserve thin marks better than the 512px thumbnails.
const BLANK_ANALYSIS_SIZE = 1600;
const MIN_PAPER_LIGHTNESS = 225;
const inkThresholds = [
  { connected: 5, isolated: 16 },
  { connected: 9, isolated: 26 },
  { connected: 16, isolated: 40 },
];

export async function checkBlankPage(source: StoredScanPage, signal: AbortSignal) {
  try {
    const { pipeline } = await scanPageInput(source);
    signal.throwIfAborted();
    // A quarter-turn preserves brightness and horizontal/vertical adjacency.
    // Work in the saved crop without allocating a second bitmap for rotation.
    const { data, info } = await pipeline
      .resize({
        width: BLANK_ANALYSIS_SIZE,
        height: BLANK_ANALYSIS_SIZE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: '#fff' })
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    signal.throwIfAborted();
    const pixelCount = info.width * info.height;
    const red = new Uint32Array(256);
    const green = new Uint32Array(256);
    const blue = new Uint32Array(256);
    for (let pixel = 0; pixel < data.length; pixel += info.channels) {
      red[data[pixel]]++;
      green[data[pixel + 1]]++;
      blue[data[pixel + 2]]++;
    }

    // Estimate the paper color from the bright end of each channel. Checking
    // channels individually retains colored marks that can be faint in grayscale.
    const brightPixels = pixelCount * 0.1;
    const [paperRed, paperGreen, paperBlue] = [red, green, blue].map((histogram) => {
      let value = 255;
      let counted = histogram[value];
      while (counted < brightPixels) counted += histogram[--value];
      return value;
    });
    if (Math.min(paperRed, paperGreen, paperBlue) < MIN_PAPER_LIGHTNESS) return null;

    let isolated = 0;
    let connected = 0;
    const contrast = new Uint8Array(pixelCount);
    for (let i = 0, pixel = 0; i < pixelCount; i++, pixel += info.channels) {
      const difference = Math.max(
        Math.abs(paperRed - data[pixel]),
        Math.abs(paperGreen - data[pixel + 1]),
        Math.abs(paperBlue - data[pixel + 2]),
      );
      contrast[i] = difference;
      isolated = Math.max(isolated, difference);
      if (i % info.width !== 0)
        connected = Math.max(connected, Math.min(difference, contrast[i - 1]));
      if (i >= info.width)
        connected = Math.max(connected, Math.min(difference, contrast[i - info.width]));
    }
    const level = inkThresholds.findIndex(
      (threshold) => connected < threshold.connected && isolated < threshold.isolated,
    );
    return level < 0 ? null : blankPageSensitivities[level];
  } catch (error) {
    signal.throwIfAborted();
    throw scanDecodeError(error) ?? new AppError(422, 'Could not analyze the scanned page.');
  }
}

// Metadata alone accepts truncated images. Require complete PNG framing and a
// full strict decode before offering an unpublished acquisition for recovery.
export async function validateScanImage(path: string) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Not a regular page image');
    const data = await readFile(path);
    if (!data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
      throw new Error('Not a PNG');
    let offset = 8;
    let complete = false;
    while (offset + 12 <= data.length) {
      const length = data.readUInt32BE(offset);
      const type = data.toString('ascii', offset + 4, offset + 8);
      offset += length + 12;
      if (offset > data.length) break;
      if (type === 'IEND') {
        complete = length === 0 && offset === data.length;
        break;
      }
    }
    if (!complete) throw new Error('Incomplete PNG');
    await sharp(data, { limitInputPixels: MAX_SCAN_PIXELS, failOn: 'warning' }).raw().toBuffer();
  } catch (error) {
    const knownError = scanDecodeError(error);
    if (knownError) throw knownError;
    throw new AppError(422, 'A scanned page is incomplete or damaged. Try scanning it again.');
  }
}
