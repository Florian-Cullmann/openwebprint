import type {
  Device,
  DeviceInput,
  DiscoveryResult,
  ScanOptions,
  ScanSources,
} from '@openwebprint/shared';
import { scanSettingsError } from '@openwebprint/shared';
import { AppError } from '../../errors.js';
import type { ScannerBackend } from '../types.js';
import { powershell, type PowerShell } from './powershell.js';
import * as scripts from './scan-scripts.js';

const PREFIX = 'wia://';
function deviceId(address: string) {
  let id = '';
  try {
    if (address.startsWith(PREFIX)) id = decodeURIComponent(address.slice(PREFIX.length));
  } catch {
    // Reported below.
  }
  if (!id || /[\x00-\x1f\x7f]/.test(id))
    throw new AppError(400, 'Choose a Windows scanner from the discovery results.');
  return id;
}

interface WiaCapabilities {
  resolutions: number[] | { min: number; max: number; step: number } | null;
  dataTypes: number[] | null;
  bed: { width: number; height: number } | null;
}

export function wiaSources(found: WiaCapabilities): ScanSources {
  const colorModes = [
    ...(found.dataTypes?.includes(3) ? ['Color'] : []),
    ...(found.dataTypes?.includes(2) ? ['Gray'] : []),
  ];
  return {
    // Only the flatbed is implemented; a document feeder is not offered yet.
    sources: [],
    duplex: false,
    ...(found.resolutions ? { resolutions: found.resolutions } : {}),
    ...(found.dataTypes ? { colorModes } : {}),
    // WIA reports the bed in thousandths of an inch.
    ...(found.bed
      ? {
          acquisitionArea: {
            widthMm: Math.floor(found.bed.width * 0.254) / 10,
            heightMm: Math.floor(found.bed.height * 0.254) / 10,
          },
        }
      : {}),
  };
}

export class WiaScannerBackend implements ScannerBackend {
  readonly id = 'wia';
  constructor(private readonly run: PowerShell = powershell) {}
  accepts(address: string) {
    return address.startsWith(PREFIX);
  }
  async discover(): Promise<DiscoveryResult> {
    try {
      const found = (await this.run(scripts.LIST_SCANNERS)) as {
        scanners: { id: string; name: string }[];
      };
      return {
        devices: found.scanners.map((s) => ({
          name: s.name.trim().slice(0, 80),
          kind: 'scanner' as const,
          address: PREFIX + encodeURIComponent(s.id),
          location: '',
        })),
        warnings: [],
      };
    } catch (e) {
      return { devices: [], warnings: [(e as Error).message] };
    }
  }
  async add(input: DeviceInput, id: string): Promise<Device> {
    const target = deviceId(input.address);
    // Connect once so that a scanner Windows cannot open is not saved.
    await this.run(scripts.SCANNER_CAPABILITIES, { OWP_DEVICE: target }, 60_000);
    return this.inspect({
      ...input,
      id,
      target,
      mode: 'hardware',
      provider: 'wia',
      status: 'unknown',
    });
  }
  async inspect(device: Device): Promise<Device> {
    return { ...device, status: 'unknown', detail: 'Availability is checked when scanning.' };
  }
  async scanSources(device: Device, source?: string, signal?: AbortSignal): Promise<ScanSources> {
    if (source) throw new AppError(400, 'The scanner does not support the selected source.');
    try {
      return wiaSources(
        (await this.run(
          scripts.SCANNER_CAPABILITIES,
          { OWP_DEVICE: device.target! },
          60_000,
          signal,
        )) as WiaCapabilities,
      );
    } catch {
      signal?.throwIfAborted();
      return {
        sources: [],
        duplex: false,
        warning: 'Scanner capabilities could not be determined.',
      };
    }
  }
  async scan(
    device: Device,
    outputPath: string,
    options: ScanOptions,
    _pageLimit?: number,
    signal?: AbortSignal,
  ) {
    if (options.batch || options.duplex || options.source)
      throw new AppError(400, 'Only flatbed scanning is supported on Windows for now.');
    const capabilities = await this.scanSources(device, undefined, signal);
    const settingsError = scanSettingsError(capabilities, options);
    if (settingsError) throw new AppError(400, settingsError);
    await this.run(
      scripts.SCAN,
      {
        OWP_DEVICE: device.target!,
        OWP_OUTPUT: outputPath,
        OWP_DPI: String(options.resolution),
        OWP_INTENT: options.color === 'Gray' ? '2' : '1',
      },
      300_000,
      signal,
    );
  }
}
