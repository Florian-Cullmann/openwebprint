import ipp from '@sealsystems/ipp';
import type {
  Device,
  DeviceInput,
  PrintOptions,
  JobStatus,
  DiscoveryResult,
} from '@openwebprint/shared';
import { PRINT_SIDES, PRINT_COLOR_MODES } from '@openwebprint/shared';
import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.js';
import type { StoredJob } from '../store.js';
import { command, CommandError, type Command } from './command.js';
import type { DeviceSetupOptions, PrinterBackend } from './types.js';

type Attributes = Record<string, unknown>;
export type IppRequest = (
  queue: string,
  operation: string,
  attributes?: Attributes,
) => Promise<Attributes>;
export function cupsIpp(server: string): IppRequest {
  return (queue, operation, attributes = {}) =>
    new Promise((resolve, reject) => {
      const url = `http://${server}/printers/${encodeURIComponent(queue)}`;
      const printer = ipp.Printer(url, {
        version: '2.0',
        timeout: 10_000,
        uri: `ipp://${server}/printers/${encodeURIComponent(queue)}`,
      });
      printer.execute(
        operation,
        { 'operation-attributes-tag': { 'requesting-user-name': 'openwebprint', ...attributes } },
        (error: Error | null, response: { statusCode: string; [key: string]: unknown }) => {
          if (error || !response?.statusCode?.startsWith('successful')) {
            reject(new AppError(502, 'CUPS did not return a valid IPP response.'));
            return;
          }
          resolve(
            (response['printer-attributes-tag'] ??
              response['job-attributes-tag'] ??
              {}) as Attributes,
          );
        },
      );
    });
}
const queuePattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,126}$/;
export function validateQueue(queue: string) {
  if (!queuePattern.test(queue)) throw new AppError(400, 'Invalid CUPS queue name.');
  return queue;
}
export function validatePrinterUri(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError(400, 'Enter a valid ipp:// or ipps:// address.');
  }
  if (
    !['ipp:', 'ipps:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    /[\s\x00-\x1f]/.test(value)
  ) {
    throw new AppError(
      400,
      'Only IPP/IPPS addresses without credentials, query strings or fragments are allowed.',
    );
  }
  return url.href;
}
const list = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const states: Record<string, JobStatus> = {
  3: 'queued',
  4: 'queued',
  5: 'processing',
  6: 'processing',
  7: 'canceled',
  8: 'failed',
  9: 'completed',
  pending: 'queued',
  'pending-held': 'queued',
  processing: 'processing',
  'processing-stopped': 'processing',
  canceled: 'canceled',
  aborted: 'failed',
  completed: 'completed',
};

// Printing through a CUPS scheduler (Linux, macOS and the Docker image).
export class CupsPrinterBackend implements PrinterBackend {
  readonly id = 'cups';
  private readonly request: IppRequest;
  constructor(
    private readonly server: string,
    private readonly run: Command = command,
    request?: IppRequest,
  ) {
    this.request = request ?? cupsIpp(server);
  }
  accepts(address: string) {
    return /^(cups|ipps?):/i.test(address);
  }
  private cups(executable: string, args: string[]) {
    return this.run(executable, ['-h', this.server, ...args]);
  }
  async discover(): Promise<DiscoveryResult> {
    const devices: DeviceInput[] = [];
    try {
      const output = await this.cups('lpstat', ['-v']);
      for (const line of output.split('\n')) {
        const match = /^device for ([^:]+):\s*(.+)$/.exec(line);
        if (match && queuePattern.test(match[1]))
          devices.push({
            name: match[1],
            kind: 'printer',
            address: `cups://${match[1]}`,
            location: '',
          });
      }
    } catch (e) {
      if (!(e instanceof CommandError && e.reason === 'empty-destinations'))
        return { devices, warnings: [`CUPS: ${(e as Error).message}`] };
    }
    return { devices, warnings: [] };
  }
  async add(input: DeviceInput, id: string, options?: DeviceSetupOptions): Promise<Device> {
    let queue: string;
    const existingQueue = input.address.startsWith('cups://');
    if (existingQueue) {
      queue = validateQueue(input.address.slice(7));
      await this.cups('lpstat', ['-p', queue]);
    } else {
      const uri = validatePrinterUri(input.address);
      // A replacement must never repoint the current queue or one owned by another user.
      queue = `owp_${(options?.replacing ? randomUUID() : id).replaceAll('-', '')}`;
      // Discovery can see the queue as soon as lpadmin creates it.
      options?.reserveQueue(queue);
      await this.cups('lpadmin', [
        '-p',
        queue,
        '-E',
        '-v',
        uri,
        '-m',
        'everywhere',
        '-o',
        'printer-is-shared=false',
      ]);
    }
    const device = await this.inspect({
      ...input,
      id,
      target: queue,
      mode: 'hardware',
      provider: 'cups',
      status: 'unknown',
    });
    if (options?.replacing) {
      const caps = device.capabilities;
      if (!caps?.colorModes?.length || !caps.sides?.length || !caps.media.length) {
        if (!existingQueue) await this.cups('lpadmin', ['-x', queue]);
        if (!caps)
          throw new AppError(502, 'Unable to retrieve print options. Check the CUPS connection.');
        throw new AppError(
          422,
          'The new printer must support a color mode, sides option and paper size used by this app.',
        );
      }
    }
    return device;
  }
  async inspect(device: Device): Promise<Device> {
    try {
      const attrs = await this.request(validateQueue(device.target!), 'Get-Printer-Attributes');
      const reasons = list(attrs['printer-state-reasons']).join(', ');
      const offline = /offline|connecting-to-device|paused|shutdown/.test(reasons);
      const state =
        ({ idle: 3, processing: 4, stopped: 5 } as Record<string, number>)[
          String(attrs['printer-state'])
        ] ?? Number(attrs['printer-state']);
      const media = ['iso_a4_210x297mm', 'na_letter_8.5x11in', 'iso_a5_148x210mm'] as const;
      const colorModes =
        attrs['print-color-mode-supported'] == null
          ? undefined
          : PRINT_COLOR_MODES.filter((mode) =>
              list(attrs['print-color-mode-supported']).includes(mode),
            );
      return {
        ...device,
        status:
          offline || state === 5
            ? 'offline'
            : state === 4
              ? 'busy'
              : state === 3
                ? 'ready'
                : 'unknown',
        detail: reasons && reasons !== 'none' ? reasons : 'CUPS queue status',
        capabilities: {
          color: colorModes?.includes('color') ?? false,
          colorModes,
          sides:
            attrs['sides-supported'] == null
              ? undefined
              : PRINT_SIDES.filter((side) => list(attrs['sides-supported']).includes(side)),
          media: media.filter((m) => list(attrs['media-supported']).includes(m)),
        },
      };
    } catch {
      return {
        ...device,
        status: 'unknown',
        capabilities: undefined,
        detail: 'CUPS queue is unreachable.',
      };
    }
  }
  async print(device: Device, filePath: string, title: string, options: PrintOptions) {
    const queue = validateQueue(device.target!);
    const output = await this.cups('lp', [
      '-d',
      queue,
      '-t',
      title,
      '-n',
      String(options.copies),
      '-o',
      `print-color-mode=${options.color}`,
      '-o',
      `sides=${options.sides}`,
      '-o',
      `media=${options.media}`,
      '-o',
      'fit-to-page',
      '--',
      filePath,
    ]);
    const match = /request id is (\S+)-(\d+)/.exec(output);
    if (!match || match[1] !== queue)
      throw new AppError(
        502,
        'CUPS did not return a job ID. Check the queue before printing again.',
      );
    return match[2];
  }
  async poll(job: StoredJob, device: Device) {
    try {
      const attrs = await this.request(validateQueue(device.target!), 'Get-Job-Attributes', {
        'job-id': Number(job.externalId),
      });
      const state = states[String(attrs['job-state'])] ?? 'unknown';
      return {
        status: state,
        error: state === 'failed' ? 'CUPS aborted this job. Check the CUPS logs.' : undefined,
      };
    } catch {
      return {
        status: 'unknown' as const,
        error: 'CUPS job status is currently unavailable.',
      };
    }
  }
  async cancel(job: StoredJob, device: Device) {
    if (!/^\d+$/.test(job.externalId ?? '')) throw new AppError(400, 'Invalid job ID.');
    await this.cups('cancel', [`${validateQueue(device.target!)}-${job.externalId}`]);
  }
}
