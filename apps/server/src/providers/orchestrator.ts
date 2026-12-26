import type {
  Device,
  DeviceInput,
  DiscoveryResult,
  PrintOptions,
  ScanOptions,
  ScanSources,
} from '@openwebprint/shared';
import { AppError } from '../errors.js';
import type { StoredJob } from '../store.js';
import type {
  DeviceSetupOptions,
  DiscoverySource,
  JobUpdate,
  PrinterBackend,
  Provider,
  ScannerBackend,
} from './types.js';

const UNSUPPORTED_SYSTEM =
  'Printing and scanning with hardware are not yet supported on this operating system.';
const BACKEND_UNAVAILABLE =
  'This device needs a hardware backend that is not available on this system.';

export interface HardwareBackends {
  printers: PrinterBackend[];
  scanners: ScannerBackend[];
  // Sources that only find candidates, such as mDNS. Backends enumerate their own.
  discovery?: DiscoverySource[];
}

// The application-facing Provider. New devices go to the first backend of their
// kind that accepts the address; saved devices stay with the backend that
// configured them. There is deliberately no fallback to another engine.
export class HardwareOrchestrator implements Provider {
  constructor(private readonly backends: HardwareBackends) {}

  private printer(device: Device) {
    const backend = this.backends.printers.find((b) => b.id === device.provider);
    if (!backend) throw new AppError(501, BACKEND_UNAVAILABLE);
    return backend;
  }
  private scanner(device: Device) {
    const backend = this.backends.scanners.find((b) => b.id === device.provider);
    if (!backend) throw new AppError(501, BACKEND_UNAVAILABLE);
    return backend;
  }

  async discover(): Promise<DiscoveryResult> {
    const { printers, scanners, discovery = [] } = this.backends;
    const sources: DiscoverySource[] = [...printers, ...scanners, ...discovery];
    if (!sources.length) return { devices: [], warnings: [UNSUPPORTED_SYSTEM] };
    const devices: DeviceInput[] = [];
    const warnings: string[] = [];
    let hostDiscovery: DiscoveryResult['hostDiscovery'];
    await Promise.all(
      sources.map(async (source) => {
        const found = await source.discover();
        devices.push(...found.devices);
        warnings.push(...found.warnings);
        hostDiscovery = found.hostDiscovery ?? hostDiscovery;
      }),
    );
    if (!devices.length)
      warnings.push(
        'No devices responded to discovery. Check that devices are powered on and connected to the same network, allow Local Network access if your OS requests it, or add a device by IP address.',
      );
    return {
      devices: [...new Map(devices.map((d) => [d.address, d])).values()],
      warnings,
      ...(hostDiscovery ? { hostDiscovery } : {}),
    };
  }
  async add(input: DeviceInput, id: string, options?: DeviceSetupOptions): Promise<Device> {
    const candidates = input.kind === 'scanner' ? this.backends.scanners : this.backends.printers;
    // With no match, the preferred backend explains what is wrong with the address.
    const backend = candidates.find((b) => b.accepts(input.address)) ?? candidates[0];
    if (!backend) throw new AppError(501, UNSUPPORTED_SYSTEM);
    return backend.add(input, id, options);
  }
  async inspect(device: Device): Promise<Device> {
    const candidates = device.kind === 'scanner' ? this.backends.scanners : this.backends.printers;
    const backend = candidates.find((b) => b.id === device.provider);
    if (!backend)
      return {
        ...device,
        status: 'unknown',
        capabilities: undefined,
        detail: BACKEND_UNAVAILABLE,
      };
    return backend.inspect(device);
  }
  async print(device: Device, filePath: string, title: string, options: PrintOptions) {
    return this.printer(device).print(device, filePath, title, options);
  }
  async poll(job: StoredJob, device: Device): Promise<JobUpdate> {
    return this.printer(device).poll(job, device);
  }
  async cancel(job: StoredJob, device: Device) {
    return this.printer(device).cancel(job, device);
  }
  async scanSources(device: Device, source?: string, signal?: AbortSignal): Promise<ScanSources> {
    return this.scanner(device).scanSources(device, source, signal);
  }
  async scan(
    device: Device,
    outputPath: string,
    options: ScanOptions,
    pageLimit?: number,
    signal?: AbortSignal,
  ) {
    return this.scanner(device).scan(device, outputPath, options, pageLimit, signal);
  }
}
