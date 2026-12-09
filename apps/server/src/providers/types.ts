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
