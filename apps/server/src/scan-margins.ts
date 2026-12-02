import sharp from 'sharp';
import {
  FALLBACK_SCAN_COLOR_MODES,
  FALLBACK_SCAN_RESOLUTIONS,
  MAX_SCAN_PIXELS,
  supportsScanResolution,
  type ScanArea,
  type ScanCapabilities,
  type ScanMargins,
} from '@openwebprint/shared';
import { AppError } from './errors.js';

// Measures the dark frame a scanner captures around an empty, closed glass (or
// a blank sheet in a feeder) so that frame can be skipped at acquisition.
const SEARCH_MM = 8; // anything darker and deeper is a document or an open lid
const CORNER_MM = 3; // near a corner, dark pixels belong to the adjacent edge
const SAFETY_MM = 0.3; // the soft transition just beyond the darkest pixels
const PAPER_MIN = 160; // a lighter centre is required to tell frame from paper

// 300 dpi resolves 0.1 mm while keeping the measuring scan small.
export function measuringResolution(capabilities: ScanCapabilities) {
  const resolutions = capabilities.resolutions ?? FALLBACK_SCAN_RESOLUTIONS;
  if (supportsScanResolution(resolutions, 300)) return 300;
  if (Array.isArray(resolutions))
    return [...resolutions].sort((a, b) => Math.abs(a - 300) - Math.abs(b - 300))[0] ?? 300;
  const { min, max, step } = resolutions;
  const target = Math.min(Math.max(300, min), max);
  return step ? Math.min(max, min + Math.round((target - min) / step) * step) : target;
}
export function measuringColor(capabilities: ScanCapabilities) {
  const modes = capabilities.colorModes ?? FALLBACK_SCAN_COLOR_MODES;
  return (
    modes.find((mode) => /gr[ae]y/i.test(mode)) ??
    modes.find((mode) => mode !== 'Lineart') ??
    'Gray'
  );
}

export async function measureScanFrame(path: string, area: ScanArea): Promise<ScanMargins> {
  const { data, info } = await sharp(path, { limitInputPixels: MAX_SCAN_PIXELS })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return measureFrame(data, info.width, info.height, area);
}

export function measureFrame(
  pixels: Uint8Array,
  width: number,
  height: number,
  area: ScanArea,
): ScanMargins {
  // Use the delivered pixel pitch: scanners may round the requested area or resolution.
  const perMmX = width / area.widthMm;
  const perMmY = height / area.heightMm;
  const at = (x: number, y: number) => pixels[y * width + x];
  const paper = centreMedian(pixels, width, height);
  if (paper < PAPER_MIN)
    throw new AppError(
      422,
      'The measuring scan is too dark. Leave the glass empty with the lid closed, or load one blank white sheet into the feeder, then measure again.',
    );
  const threshold = paper * 0.8;
  function edge(
    length: number,
    perMm: number,
    cornerPerMm: number,
    pixel: (along: number, depth: number) => number,
  ) {
    const limit = Math.round(SEARCH_MM * perMm);
    const corner = Math.round(CORNER_MM * cornerPerMm);
    const depths: number[] = [];
    for (let along = corner; along < length - corner; along++) {
      let depth = 0;
      while (depth < limit && pixel(along, depth) < threshold) depth++;
      depths.push(depth);
    }
    if (!depths.length) return 0;
    depths.sort((a, b) => a - b);
    // The 99th percentile ignores dust, yet keeps a frame that only covers part of the edge.
    const deepest = depths[Math.floor((depths.length - 1) * 0.99)];
    if (deepest >= limit)
      throw new AppError(
        422,
        'Something dark covers an edge of the measuring scan. Remove any document, close the lid and measure again.',
      );
    return deepest ? Math.ceil((deepest / perMm + SAFETY_MM) * 10) / 10 : 0;
  }
  return {
    top: edge(width, perMmY, perMmX, (x, depth) => at(x, depth)),
    left: edge(height, perMmX, perMmY, (y, depth) => at(depth, y)),
    right: edge(height, perMmX, perMmY, (y, depth) => at(width - 1 - depth, y)),
    bottom: edge(width, perMmY, perMmX, (x, depth) => at(x, height - 1 - depth)),
  };
}

function centreMedian(pixels: Uint8Array, width: number, height: number) {
  const histogram = new Uint32Array(256);
  let count = 0;
  for (let y = Math.floor(height / 4); y < Math.ceil((height * 3) / 4); y++)
    for (let x = Math.floor(width / 4); x < Math.ceil((width * 3) / 4); x++) {
      histogram[pixels[y * width + x]]++;
      count++;
    }
  let seen = 0;
  for (let value = 0; value < 256; value++) {
    seen += histogram[value];
    if (seen * 2 >= count) return value;
  }
  return 0;
}
