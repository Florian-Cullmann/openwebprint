import type {
  Device,
  DeviceInput,
  ScanOptions,
  ScanSources,
  DiscoveryResult,
} from '@openwebprint/shared';
import { MAX_SCAN_PAGES, scanSettingsError } from '@openwebprint/shared';
import { dirname, basename, join } from 'node:path';
import { AppError } from '../errors.js';
import { command, CommandError, type Command } from './command.js';
import type { ScannerBackend } from './types.js';
import { saneCapabilities } from './sane-capabilities.js';

export function validateScanner(value: string) {
  if (
    !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*:.+/.test(value) ||
    /[\x00-\x1f\x7f]/.test(value) ||
    value.length > 512
  ) {
    throw new AppError(400, 'Enter a valid SANE device ID, e.g. airscan:e0:Brother.');
  }
  return value;
}
export function validateHostScanner(value: string) {
  const match = /^airscan:escl:([^:\x00-\x1f\x7f]{1,80}):(https?:\/\/.+)$/.exec(value);
  if (!match || value.length > 512) throw new AppError(400, 'Invalid AirScan discovery address.');
  let url: URL;
  try {
    url = new URL(match[2]);
  } catch {
    throw new AppError(400, 'Invalid AirScan URL.');
  }
  if (
    !url.hostname ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    /[\s\x00-\x1f\x7f]/.test(match[2])
  )
    throw new AppError(400, 'Invalid AirScan discovery address.');
  return validateScanner(value);
}
// Scanning through SANE's scanimage, including sane-airscan devices.
export class SaneScannerBackend implements ScannerBackend {
  readonly id = 'sane';
  constructor(private readonly run: Command = command) {}
  accepts(address: string) {
    // SANE IDs are "backend:device". Other engines must be registered before this one.
    return address.includes(':');
  }
  async discover(): Promise<DiscoveryResult> {
    const devices: DeviceInput[] = [];
    try {
      const output = await this.run('scanimage', ['--formatted-device-list=%d\t%v %m%n'], 35_000);
      for (const line of output.trim().split('\n')) {
        const [address, name] = line.split('\t');
        if (address && name)
          devices.push({
            name: name.trim().slice(0, 80),
            kind: 'scanner',
            address,
            location: '',
          });
      }
    } catch (e) {
      return { devices, warnings: [`SANE: ${(e as Error).message}`] };
    }
    return { devices, warnings: [] };
  }
  async add(input: DeviceInput, id: string): Promise<Device> {
    const target = validateScanner(input.address);
    // Probe the exact backend before storing it; discovery alone is not a health check.
    await this.run('scanimage', ['--device-name', target, '--all-options'], 20_000);
    return {
      ...input,
      target,
      id,
      mode: 'hardware',
      provider: 'sane',
      status: 'unknown',
      detail: 'SANE device configured. Availability is checked when scanning.',
    };
  }
  async inspect(device: Device): Promise<Device> {
    return { ...device, status: 'unknown', detail: 'Availability is checked when scanning.' };
  }
  async scanSources(device: Device, source?: string, signal?: AbortSignal): Promise<ScanSources> {
    signal?.throwIfAborted();
    const args = ['--device-name', validateScanner(device.target!)];
    let capabilities: ScanSources;
    try {
      capabilities = saneCapabilities(
        await this.run('scanimage', [...args, '--all-options'], 20_000, signal),
      );
    } catch {
      signal?.throwIfAborted();
      return {
        sources: [],
        duplex: false,
        warning: 'Scanner capabilities could not be determined.',
      };
    }
    if (!source) return capabilities;
    if (!capabilities.sources.some((s) => s.name === source))
      throw new AppError(400, 'The scanner does not support the selected source.');
    try {
      const selected = saneCapabilities(
        await this.run('scanimage', [...args, '--source', source, '--all-options'], 20_000, signal),
      );
      return { ...selected, sources: capabilities.sources };
    } catch {
      signal?.throwIfAborted();
      return {
        sources: capabilities.sources,
        duplex: false,
        warning: 'Capabilities for this paper source could not be determined.',
      };
    }
  }
  async scan(
    device: Device,
    outputPath: string,
    options: ScanOptions,
    pageLimit = MAX_SCAN_PAGES,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (options.batch && !options.source)
      throw new AppError(400, 'Choose a document feeder source for batch scanning.');
    const capabilities = await this.scanSources(device, options.source, signal);
    signal?.throwIfAborted();
    const settingsError = scanSettingsError(capabilities, options);
    if (settingsError) throw new AppError(400, settingsError);
    if (options.source || options.duplex) {
      const source = capabilities.sources.find((s) => s.name === options.source);
      if (options.source && !source && capabilities.warning)
        throw new AppError(
          409,
          'Scanner paper sources are unavailable. Retry discovery or use the device default.',
        );
      if (options.source && !source)
        throw new AppError(400, 'The scanner does not support the selected source.');
      if (options.batch && !source?.feeder)
        throw new AppError(400, 'Batch scanning requires a document feeder.');
      if (options.duplex && !capabilities.duplex)
        throw new AppError(400, 'The scanner does not support the duplex option.');
    }
    try {
      await this.run(
        'scanimage',
        [
          '--device-name',
          validateScanner(device.target!),
          '--format=png',
          ...(options.batch
            ? [
                `--batch=${join(dirname(outputPath).replaceAll('%', '%%'), basename(outputPath))}`,
                `--batch-count=${pageLimit}`,
              ]
            : ['--output-file', outputPath]),
          ...(options.source ? ['--source', options.source] : []),
          ...(options.duplex ? ['--duplex=yes'] : []),
          '--resolution',
          String(options.resolution),
          '--mode',
          options.color,
          // Apply the exact area checked above, after source/resolution/mode.
          ...(capabilities.acquisitionArea
            ? [
                '-x',
                String(capabilities.acquisitionArea.widthMm),
                '-y',
                String(capabilities.acquisitionArea.heightMm),
              ]
            : []),
        ],
        options.batch ? 600_000 : 120_000,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (!(options.batch && error instanceof CommandError && error.reason === 'no-documents'))
        throw error;
      // The service requires at least one complete image before publishing the batch.
    }
  }
}
