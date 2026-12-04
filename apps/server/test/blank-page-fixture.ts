import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { exportScanPages } from '../src/documents.js';
import { Store, type StoredJob, type StoredScanPage } from '../src/store.js';

const id = (number: number) => `83000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
export const blankScanId = id(0);
const samples = [
  'written',
  'blank',
  'faint',
  'noise',
  'speck',
  'very faint',
  'colored ink',
] as const;

export async function seedBlankScan(store: Store, count: number = samples.length) {
  const scanDirectory = join(store.directory, 'files', `${blankScanId}.pages`);
  await mkdir(scanDirectory, { recursive: true });
  const scanPages: StoredScanPage[] = [];
  for (const [index, sample] of samples.slice(0, count).entries()) {
    const path = join(scanDirectory, `page-${index + 1}.png`);
    const width = 300;
    const height = 400;
    if (sample === 'noise' || sample === 'speck') {
      const pixels = Buffer.alloc(width * height, 255);
      if (sample === 'noise') {
        let noise = 17;
        for (let i = 0; i < pixels.length; i++) {
          noise = (noise * 16807) % 2147483647;
          pixels[i] = 242 + (noise % 8);
        }
      } else {
        pixels[42 * width + 56] = 0;
      }
      await sharp(pixels, { raw: { width, height, channels: 1 } })
        .toColourspace('b-w')
        .png()
        .toFile(path);
    } else {
      const ink = {
        written:
          '<text x="30" y="60" font-family="sans-serif" font-size="21">Sample scan</text><path d="M30 90h96m-96 18h88m-88 18h92" stroke="#424c51" stroke-width="3"/>',
        blank: '',
        faint:
          '<path d="M36 61V45h8m-8 7h6m7 9V45m6 16V45h5m-5 7h4m-4 9h5" stroke="#eaeaea" stroke-width="1.5" fill="none"/>',
        'very faint': '<path d="M35 55h12" stroke="#f4f4f4" stroke-width="2"/>',
        'colored ink': '<path d="M35 55h12" stroke="#e8e7e1" stroke-width="2"/>',
      }[sample];
      const paper = sample === 'colored ink' ? '#ffffe1' : 'white';
      await sharp(
        Buffer.from(
          `<svg width="${width}" height="${height}"><rect width="100%" height="100%" fill="${paper}"/>${ink}</svg>`,
        ),
      )
        .png()
        .toFile(path);
    }
    scanPages.push({ id: id(index + 1), rotation: 0, path, resolution: 300 });
  }

  const filePath = join(scanDirectory, 'document.pdf');
  const previewPath = join(scanDirectory, 'preview.png');
  await exportScanPages(scanPages, filePath, previewPath);
  const createdAt = new Date().toISOString();
  const job: StoredJob = {
    id: blankScanId,
    deviceId: id(100),
    deviceName: 'Sample scanner',
    kind: 'scan',
    title: 'Sample duplex scan',
    status: 'completed',
    createdAt,
    updatedAt: createdAt,
    mode: 'demo',
    options: { resolution: 300, color: 'Color' },
    hasFile: true,
    filePath,
    previewPath,
    scanDirectory,
    scanPages,
    scanRevision: 'initial',
  };
  store.putJob(job);
  return job;
}

export async function seedBlankPageBrowser(directory: string) {
  const store = new Store(directory);
  try {
    store.set('mode', 'demo');
    store.set('onboarding-phase', 'complete');
    const job = await seedBlankScan(store, 4);
    store.putDevice({
      id: job.deviceId,
      name: job.deviceName,
      kind: 'scanner',
      address: 'demo://brother-scanner',
      location: 'Test fixture',
      provider: 'demo',
      mode: 'demo',
      status: 'ready',
    });
  } finally {
    store.close();
  }
}
