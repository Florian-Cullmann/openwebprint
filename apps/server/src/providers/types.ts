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
// Request options plus the edges configured for the scanner. Margins are a
// device setting resolved by the service, never taken from a scan request.
export type AcquisitionOptions = ScanOptions & { margins?: ScanMargins };
export interface JobUpdate {
  status: JobStatus;
  error?: string;
}
export interface Provider {
  discover(): Promise<DiscoveryResult>;
  add(input: DeviceInput, id: string): Promise<Device>;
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
