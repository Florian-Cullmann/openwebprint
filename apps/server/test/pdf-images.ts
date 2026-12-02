import { expect } from 'vitest';
import { crc32, inflateSync } from 'node:zlib';
import { PDFDict, PDFName, PDFNumber, PDFRawStream, type PDFPage } from 'pdf-lib';
import sharp from 'sharp';

export function pageImage(page: PDFPage) {
  const images = page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict);
  return images.lookup(images.keys()[0]) as PDFRawStream;
}
export function pngChunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), data.length + 8);
  return out;
}
export function pngFile(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  idat: Buffer,
) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = bitDepth;
  header[9] = colorType;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
// Decoded pixels of a PDF image. PNG data embedded directly keeps its row
// filters (Predictor 15), so it is wrapped back into a PNG for sharp.
export async function imagePixels(image: PDFRawStream) {
  const params = image.dict.lookupMaybe(PDFName.of('DecodeParms'), PDFDict);
  if (!params) return inflateSync(image.contents);
  const value = (dict: PDFDict, key: string) => dict.lookup(PDFName.of(key), PDFNumber).asNumber();
  expect(value(params, 'Predictor')).toBe(15);
  expect(value(params, 'Columns')).toBe(value(image.dict, 'Width'));
  const colors = value(params, 'Colors');
  const png = pngFile(
    value(image.dict, 'Width'),
    value(image.dict, 'Height'),
    value(params, 'BitsPerComponent'),
    colors === 3 ? 2 : 0,
    Buffer.from(image.contents),
  );
  // sharp decodes 1-bit grey as three equal channels.
  const decoded = sharp(png);
  return (colors === 1 ? decoded.extractChannel(0) : decoded).raw().toBuffer();
}
