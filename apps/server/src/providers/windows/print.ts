import { randomUUID } from 'node:crypto';
import type { Device, DeviceInput, DiscoveryResult, PrintOptions } from '@openwebprint/shared';
import { AppError } from '../../errors.js';
import type { StoredJob } from '../../store.js';
import type { JobUpdate, PrinterBackend } from '../types.js';
import { powershell, type PowerShell } from './powershell.js';
import * as scripts from './print-scripts.js';

const PREFIX = 'winspool://';
function queueName(address: string) {
  let name = '';
  try {
    if (address.startsWith(PREFIX)) name = decodeURIComponent(address.slice(PREFIX.length));
  } catch {
    // Reported below.
  }
  if (!name || /[\x00-\x1f\x7f]/.test(name))
    throw new AppError(400, 'Choose a Windows printer from the discovery results.');
  return name;
}
const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);

// Prints through queues Windows already has; it never creates or changes one.
export class WindowsPrinterBackend implements PrinterBackend {
  readonly id = 'winspool';
  constructor(private readonly run: PowerShell = powershell) {}
  accepts(address: string) {
    return address.startsWith(PREFIX);
  }
  async discover(): Promise<DiscoveryResult> {
    try {
      const found = (await this.run(scripts.LIST_PRINTERS)) as { printers: unknown };
      return {
        devices: list(found.printers).map((name) => ({
          name: name.slice(0, 80),
          kind: 'printer' as const,
          address: PREFIX + encodeURIComponent(name),
          location: '',
        })),
        warnings: [],
      };
    } catch (e) {
      return { devices: [], warnings: [(e as Error).message] };
    }
  }
  async add(input: DeviceInput, id: string): Promise<Device> {
    const target = queueName(input.address);
    return this.inspect({
      ...input,
      id,
      target,
      mode: 'hardware',
      provider: 'winspool',
      status: 'unknown',
    });
  }
  async inspect(device: Device): Promise<Device> {
    try {
      const found = (await this.run(scripts.INSPECT_PRINTER, {
        OWP_PRINTER: device.target!,
      })) as Record<'status' | 'color' | 'duplex' | 'media', unknown>;
      const color = list(found.color);
      const duplex = list(found.duplex);
      const media = list(found.media);
      const colorModes: PrintOptions['color'][] = [
        ...(color.includes('Color') ? (['color'] as const) : []),
        ...(color.some((c) => c === 'Monochrome' || c === 'Grayscale')
          ? (['monochrome'] as const)
          : []),
      ];
      const status = String(found.status);
      return {
        ...device,
        status: /Offline|Error|Paper|NotAvailable/.test(status)
          ? 'offline'
          : /Printing|Processing|Busy/.test(status)
            ? 'busy'
            : status === 'Normal'
              ? 'ready'
              : 'unknown',
        detail: 'Status is reported by Windows and does not confirm physical connectivity.',
        capabilities: {
          color: colorModes.includes('color'),
          colorModes,
          sides: [
            'one-sided',
            ...(duplex.includes('TwoSidedLongEdge') ? (['two-sided-long-edge'] as const) : []),
            ...(duplex.includes('TwoSidedShortEdge') ? (['two-sided-short-edge'] as const) : []),
          ],
          media: [
            ...(media.includes('ISOA4') ? (['iso_a4_210x297mm'] as const) : []),
            ...(media.includes('NorthAmericaLetter') ? (['na_letter_8.5x11in'] as const) : []),
            ...(media.includes('ISOA5') ? (['iso_a5_148x210mm'] as const) : []),
          ],
        },
      };
    } catch {
      return {
        ...device,
        status: 'unknown',
        capabilities: undefined,
        detail: 'Windows could not read this printer.',
      };
    }
  }
  async print(device: Device, filePath: string, title: string, options: PrintOptions) {
    const token = `owp-${randomUUID()}`;
    await this.run(
      scripts.PRINT,
      {
        OWP_PRINTER: device.target!,
        OWP_FILE: filePath,
        OWP_TITLE: title.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80),
        OWP_TOKEN: token,
        OWP_COPIES: String(options.copies),
        OWP_COLOR: options.color,
        OWP_DUPLEX: {
          'one-sided': 'Simplex',
          'two-sided-long-edge': 'Vertical',
          'two-sided-short-edge': 'Horizontal',
        }[options.sides],
        OWP_PAPER: {
          iso_a4_210x297mm: 'A4',
          'na_letter_8.5x11in': 'Letter',
          iso_a5_148x210mm: 'A5',
        }[options.media],
      },
      300_000,
    );
    return token;
  }
  async poll(job: StoredJob, device: Device): Promise<JobUpdate> {
    const found = (await this.run(scripts.JOB_STATUS, {
      OWP_PRINTER: device.target!,
      OWP_TOKEN: job.externalId!,
    })) as { status: string | null };
    // Windows removes finished jobs. Disappearance alone never proves completion.
    if (found.status === null)
      return {
        status: 'unknown',
        error: 'The job left the Windows queue. Check the printed pages before printing again.',
      };
    if (/Printed|Completed/.test(found.status)) return { status: 'completed' };
    return { status: /Printing/.test(found.status) ? 'processing' : 'queued' };
  }
  async cancel(job: StoredJob, device: Device) {
    await this.run(scripts.CANCEL_JOB, {
      OWP_PRINTER: device.target!,
      OWP_TOKEN: job.externalId!,
    });
  }
}
