import type {
  Device,
  DeviceInput,
  DiscoveryResult,
  JobStatus,
  PrintOptions,
  ScanOptions,
  ScanSources,
} from '@openwebprint/shared';
import type { StoredJob } from '../store.js';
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
    options: ScanOptions,
    pageLimit?: number,
    signal?: AbortSignal,
  ): Promise<void>;
}
