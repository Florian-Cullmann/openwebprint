import type {
  Device,
  DeviceInput,
  DiscoveryResult,
  JobStatus,
  PrintOptions,
  ScanMargins,
  ScanOptions,
  ScanSources,
} from '@openwebprint/shared';
import type { StoredJob } from '../store.js';
// Measuring only: a strip of this height at the top or bottom of the area
// inside the margins, enough to check them quickly.
export interface ScanStrip {
  at: 'top' | 'bottom';
  heightMm: number;
}
// Request options plus the edges configured for the scanner. Margins are a
// device setting resolved by the service, never taken from a scan request.
export type AcquisitionOptions = ScanOptions & {
  margins?: ScanMargins;
  strip?: ScanStrip;
  singleSided?: boolean;
};
export interface JobUpdate {
  status: JobStatus;
  error?: string;
}
export interface DeviceSetupOptions {
  replacing: boolean;
  reserveQueue: (queue: string) => void;
}
export interface Provider {
  discover(): Promise<DiscoveryResult>;
  add(input: DeviceInput, id: string, options?: DeviceSetupOptions): Promise<Device>;
  inspect(device: Device): Promise<Device>;
  print(device: Device, filePath: string, title: string, options: PrintOptions): Promise<string>;
  poll(job: StoredJob, device: Device): Promise<JobUpdate>;
  cancel(job: StoredJob, device: Device): Promise<void>;
  scanSources(device: Device, source?: string): Promise<ScanSources>;
  scan(
    device: Device,
    outputPath: string,
    options: AcquisitionOptions,
    pageLimit?: number,
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface DiscoverySource {
  // Report failures as warnings, so one broken source never hides the others.
  discover(): Promise<DiscoveryResult>;
}
// `id` is persisted as Device.provider and routes every later operation on that
// device. Never rename or reuse an id.
interface HardwareBackend extends DiscoverySource {
  readonly id: Exclude<Device['provider'], 'demo'>;
  // Chooses the engine for a new address when several serve one device kind.
  accepts(address: string): boolean;
}
export interface PrinterBackend
  extends HardwareBackend, Pick<Provider, 'add' | 'inspect' | 'print' | 'poll' | 'cancel'> {}
export interface ScannerBackend
  extends HardwareBackend, Pick<Provider, 'add' | 'inspect' | 'scan'> {
  scanSources(device: Device, source?: string, signal?: AbortSignal): Promise<ScanSources>;
}
