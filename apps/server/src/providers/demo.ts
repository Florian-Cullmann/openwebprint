import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import type { Device, DeviceInput, PrintOptions, ScanOptions } from '@openwebprint/shared';
import {
  PRINT_SIDES,
  PRINT_COLOR_MODES,
  FALLBACK_SCAN_RESOLUTIONS,
  FALLBACK_SCAN_COLOR_MODES,
  hasScanMargins,
  scanSettingsError,
  supportsScanMargins,
} from '@openwebprint/shared';
import { AppError } from '../errors.js';
import type { StoredJob } from '../store.js';
import type { AcquisitionOptions, Provider } from './types.js';
export const demoDevices: DeviceInput[] = [
  {
    name: 'Brother MFC-L2750DW',
    kind: 'printer',
    address: 'demo://brother-printer',
    location: 'Study',
  },
  {
    name: 'Brother MFC-L2750DW · Scanner',
    kind: 'scanner',
    address: 'demo://brother-scanner',
    location: 'Study',
  },
  {
    name: 'Epson EcoTank ET-4850',
    kind: 'printer',
    address: 'demo://epson-printer',
    location: 'Studio',
  },
];
export class DemoProvider implements Provider {
  async discover() {
    return { devices: demoDevices, warnings: [] };
  }
  async add(input: DeviceInput, id: string): Promise<Device> {
    const color =
      input.address === 'demo://epson-printer' ||
      (input.address !== 'demo://brother-printer' && !input.name.includes('L2750'));
    return this.configuredDevice(input, id, color);
  }
  private configuredDevice(input: DeviceInput, id: string, color: boolean): Device {
    return {
      ...input,
      id,
      provider: 'demo',
      mode: 'demo',
      status: 'ready',
      capabilities:
        input.kind === 'printer'
          ? {
              color,
              colorModes: color ? [...PRINT_COLOR_MODES] : ['monochrome'],
              sides: [...PRINT_SIDES],
              printScaling: ['fit-to-page', 'actual-size'],
              media: ['iso_a4_210x297mm', 'na_letter_8.5x11in', 'iso_a5_148x210mm'],
            }
          : undefined,
    };
  }
  async inspect(device: Device) {
    // Rebuild capabilities so devices saved before individual print capability discovery are refreshed too.
    return this.configuredDevice(
      device,
      device.id,
      device.capabilities?.color ?? !device.name.includes('L2750'),
    );
  }
  async print(_device: Device, _path: string, _title: string, _options: PrintOptions) {
    return `demo-${crypto.randomUUID()}`;
  }
  async poll(job: StoredJob) {
    const age = Date.now() - new Date(job.createdAt).getTime();
    return {
      status:
        age > 7000
          ? ('completed' as const)
          : age > 2000
            ? ('processing' as const)
            : ('queued' as const),
    };
  }
  async cancel() {}
  async scanSources() {
    return {
      sources: [
        { name: 'Flatbed', feeder: false },
        { name: 'ADF', feeder: true },
        { name: 'ADF Duplex', feeder: true },
      ],
      duplex: false,
      acquisitionArea: { widthMm: (1240 * 25.4) / 150, heightMm: (1754 * 25.4) / 150 },
      adjustableOrigin: true,
      resolutions: [...FALLBACK_SCAN_RESOLUTIONS],
      colorModes: [...FALLBACK_SCAN_COLOR_MODES],
      defaultResolution: 300,
      defaultColorMode: 'Color',
    };
  }
  async scan(
    _device: Device,
    outputPath: string,
    options: AcquisitionOptions,
    pageLimit = 100,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const capabilities = await this.scanSources();
    const adjustable = supportsScanMargins(capabilities);
    const margins = hasScanMargins(options.margins) && adjustable ? options.margins : undefined;
    const strip = adjustable ? options.strip : undefined;
    const settingsError = scanSettingsError({ ...capabilities, margins }, options);
    if (settingsError) throw new AppError(400, settingsError);
    const width = Math.round((1240 * options.resolution) / 150);
    const height = Math.round((1754 * options.resolution) / 150);
    // Skipped edges, and the rest of a measuring strip, are left out of the
    // simulated acquisition, as a scanner would.
    const px = (mm = 0) => Math.round((mm * options.resolution) / 25.4);
    const inner = {
      width: width - px(margins?.left) - px(margins?.right),
      height: height - px(margins?.top) - px(margins?.bottom),
    };
    const kept = strip ? Math.min(px(strip.heightMm), inner.height) : inner.height;
    const image = await sharp(
      Buffer.from(`<svg width="1240" height="1754" xmlns="http://www.w3.org/2000/svg">
    <rect width="1240" height="1754" fill="#fff"/><rect x="90" y="100" width="50" height="50" rx="10" fill="#24252a"/>
    <g font-family="sans-serif" fill="#202124"><text x="170" y="140" font-size="36" font-weight="bold">openwebprint</text>
    <text x="90" y="300" font-size="58" font-weight="bold">Your scan, ready to use.</text>
    <text x="90" y="370" font-size="25">One document. One browser. All on your server.</text>
    <text x="90" y="560" font-size="24">This is a simulated scan in demo mode.</text>
    <text x="90" y="610" font-size="24">No physical scanner was used.</text>
    <text x="90" y="1450" font-size="20">OPEN SOURCE · SELF HOSTED · MIT LICENSE</text></g>
    <path d="M90 760H1100M90 830H1100M90 900H850" stroke="#e3e4e8" stroke-width="12"/>
    <rect x="90" y="1070" width="1010" height="180" rx="16" fill="#f1f1f3"/>
    <text x="130" y="1170" font-family="sans-serif" fill="#24252a" font-size="30">Your documents stay on your server.</text></svg>`),
    )
      // The sample represents an A4 page at 150 dpi; scale its pixels to the
      // simulated acquisition resolution so exported dimensions stay constant.
      .resize(width, height)
      .extract({
        left: px(margins?.left),
        top: px(margins?.top) + (strip?.at === 'bottom' ? inner.height - kept : 0),
        width: inner.width,
        height: kept,
      })
      .png()
      .toBuffer();
    const count = options.batch ? (options.duplex || options.source === 'ADF Duplex' ? 4 : 3) : 1;
    for (let page = 1; page <= Math.min(count, pageLimit); page++) {
      signal?.throwIfAborted();
      await writeFile(outputPath.replace('%d', String(page)), image, { mode: 0o600 });
    }
  }
}
