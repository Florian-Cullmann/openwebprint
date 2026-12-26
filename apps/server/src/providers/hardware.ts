import { Bonjour } from 'bonjour-service';
import ipp from '@sealsystems/ipp';
import type {
  Device,
  DeviceInput,
  DiscoveryResult,
  PrintOptions,
  JobStatus,
  ScanArea,
  ScanMargins,
  PrintScaling,
} from '@openwebprint/shared';
import {
  ACTUAL_SIZE_UNSUPPORTED,
  MAX_SCAN_PAGES,
  PRINT_SIDES,
  PRINT_COLOR_MODES,
  hasScanMargins,
  scanAreaWithin,
  scanSettingsError,
  supportsScanMargins,
  type ScanSources,
} from '@openwebprint/shared';
import { randomUUID } from 'node:crypto';
import { dirname, basename, join } from 'node:path';
import { AppError } from '../errors.js';
import type { StoredJob } from '../store.js';
import { command, CommandError, type Command } from './command.js';
import type { AcquisitionOptions, DeviceSetupOptions, Provider, ScanStrip } from './types.js';
import { hostDiscovery } from './host-discovery.js';
import { saneCapabilities } from './sane-capabilities.js';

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
            reject(new AppError(502, 'The printer service did not return a valid response.'));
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
  if (!queuePattern.test(queue)) throw new AppError(400, 'Invalid printer queue name.');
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
// scanimage reads -x/-y as the extent from the -l/-t origin, so skipped edges
// move the origin and shrink the extent. A measuring strip keeps only the top
// or bottom of that area. Without margins or a strip nothing changes.
function geometry(area: ScanArea, margins?: ScanMargins, strip?: ScanStrip) {
  const inner = margins ? scanAreaWithin(area, margins) : area;
  if (!inner || (!margins && !strip))
    return ['-x', String(area.widthMm), '-y', String(area.heightMm)];
  const height = strip ? Math.min(strip.heightMm, inner.heightMm) : inner.heightMm;
  const top = (margins?.top ?? 0) + (strip?.at === 'bottom' ? inner.heightMm - height : 0);
  const mm = (value: number) => String(Number(value.toFixed(3)));
  return ['-l', mm(margins?.left ?? 0), '-t', mm(top), '-x', mm(inner.widthMm), '-y', mm(height)];
}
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

export class HardwareProvider implements Provider {
  private readonly request: IppRequest;
  constructor(
    private readonly server: string,
    private readonly run: Command = command,
    request?: IppRequest,
    private readonly hostDiscoveryFile?: string,
  ) {
    this.request = request ?? cupsIpp(server);
  }
  private cups(executable: string, args: string[]) {
    return this.run(executable, ['-h', this.server, ...args]);
  }
  async discover(): Promise<DiscoveryResult> {
    const devices: DeviceInput[] = [];
    const warnings: string[] = [];
    let host: DiscoveryResult['hostDiscovery'];
    await Promise.all([
      this.cups('lpstat', ['-v'])
        .then((output) => {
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
        })
        .catch((e: Error) => {
          if (!(e instanceof CommandError && e.reason === 'empty-destinations'))
            warnings.push(`CUPS: ${e.message}`);
        }),
      this.run('scanimage', ['--formatted-device-list=%d\t%v %m%n'], 35_000)
        .then((output) => {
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
        })
        .catch((e: Error) => warnings.push(`SANE: ${e.message}`)),
      this.networkPrinters()
        .then((found) => devices.push(...found))
        .catch(() => warnings.push('mDNS discovery is unavailable. Add devices manually.')),
      this.hostDiscoveryFile
        ? hostDiscovery(this.hostDiscoveryFile, (address, kind) =>
            kind === 'printer' ? validatePrinterUri(address) : validateHostScanner(address),
          ).then((result) => {
            devices.push(...result.devices);
            warnings.push(...result.warnings);
            host = result.hostDiscovery;
          })
        : Promise.resolve(),
    ]);
    if (!devices.length)
      warnings.push(
        'No devices responded to discovery. Check that devices are powered on and connected to the same network, allow Local Network access if your OS requests it, or add a device by IP address.',
      );
    return {
      devices: [...new Map(devices.map((d) => [d.address, d])).values()],
      warnings,
      ...(host ? { hostDiscovery: host } : {}),
    };
  }
  private networkPrinters(): Promise<DeviceInput[]> {
    return new Promise((resolve, reject) => {
      const found = new Map<string, DeviceInput>();
      const bonjour = new Bonjour(undefined, () => {
        cleanup();
        reject(new Error('mDNS unavailable'));
      });
      let timer: ReturnType<typeof setTimeout>;
      const browsers: ReturnType<Bonjour['find']>[] = [];
      function cleanup() {
        clearTimeout(timer);
        browsers.forEach((b) => b.stop());
        bonjour.destroy();
      }
      for (const type of ['ipp', 'ipps']) {
        browsers.push(
          bonjour.find({ type }, (service) => {
            const host =
              service.addresses?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? service.host;
            const path = String(service.txt?.rp ?? 'ipp/print').replace(/^\/+/, '');
            try {
              const address = validatePrinterUri(`${type}://${host}:${service.port}/${path}`);
              found.set(address, {
                name: service.name.slice(0, 80),
                kind: 'printer',
                address,
                location: String(service.txt?.note ?? '').slice(0, 80),
              });
            } catch {
              /* Ignore malformed network advertisements. */
            }
          }),
        );
      }
      timer = setTimeout(() => {
        cleanup();
        resolve([...found.values()]);
      }, 4000);
    });
  }
  async add(input: DeviceInput, id: string, options?: DeviceSetupOptions): Promise<Device> {
    if (input.kind === 'scanner') {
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
          throw new AppError(502, 'Unable to retrieve print options. Check the printer connection.');
        throw new AppError(
          422,
          'The new printer must support a color mode, sides option and paper size used by this app.',
        );
      }
    }
    return device;
  }
  async inspect(device: Device): Promise<Device> {
    if (device.kind === 'scanner')
      return { ...device, status: 'unknown', detail: 'Availability is checked when scanning.' };
    try {
      const attrs = await this.request(validateQueue(device.target!), 'Get-Printer-Attributes');
      const reasons = list(attrs['printer-state-reasons']).join(', ');
      const scaling = list(attrs['print-scaling-supported']);
      const printScaling: PrintScaling[] = [];
      if (scaling.includes('fit')) printScaling.push('fit-to-page');
      if (scaling.includes('none')) printScaling.push('actual-size');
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
        detail: reasons && reasons !== 'none' ? reasons : 'Printer queue status',
        capabilities: {
          color: colorModes?.includes('color') ?? false,
          colorModes,
          sides:
            attrs['sides-supported'] == null
              ? undefined
              : PRINT_SIDES.filter((side) => list(attrs['sides-supported']).includes(side)),
          ...(attrs['print-scaling-supported'] == null ? {} : { printScaling }),
          media: media.filter((m) => list(attrs['media-supported']).includes(m)),
        },
      };
    } catch {
      return {
        ...device,
        status: 'unknown',
        capabilities: undefined,
        detail: 'Printer queue is unreachable.',
      };
    }
  }
  async print(device: Device, filePath: string, title: string, options: PrintOptions) {
    const queue = validateQueue(device.target!);
    const supported = device.capabilities?.printScaling;
    const actualSize = options.scaling === 'actual-size';
    if (actualSize && !supported?.includes('actual-size'))
      throw new AppError(409, ACTUAL_SIZE_UNSUPPORTED);
    // Send one scaling option. Older queues still get the original fit flag.
    const scaling = actualSize
      ? 'print-scaling=none'
      : supported?.includes('fit-to-page')
        ? 'print-scaling=fit'
        : 'fit-to-page';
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
      scaling,
      // Do not let a queue's N-up default shrink otherwise unscaled content.
      ...(actualSize ? ['-o', 'number-up=1', '-o', 'ipp-attribute-fidelity=true'] : []),
      '--',
      filePath,
    ]);
    const match = /request id is (\S+)-(\d+)/.exec(output);
    if (!match || match[1] !== queue)
      throw new AppError(
        502,
        'The printer service did not return a job ID. Check the printer queue before printing again.',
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
        error:
          state === 'failed'
            ? 'The print service reported that this job failed. Check printer status and server logs.'
            : undefined,
      };
    } catch {
      return {
        status: 'unknown' as const,
        error: 'Print job status is currently unavailable.',
      };
    }
  }
  async cancel(job: StoredJob, device: Device) {
    if (!/^\d+$/.test(job.externalId ?? '')) throw new AppError(400, 'Invalid job ID.');
    await this.cups('cancel', [`${validateQueue(device.target!)}-${job.externalId}`]);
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
    options: AcquisitionOptions,
    pageLimit = MAX_SCAN_PAGES,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (options.batch && !options.source)
      throw new AppError(400, 'Choose a document feeder source for batch scanning.');
    const capabilities = await this.scanSources(device, options.source, signal);
    signal?.throwIfAborted();
    // Skipped edges are applied only where the source reports an adjustable
    // area and origin; otherwise the scan uses the whole area, as without them.
    const adjustable = supportsScanMargins(capabilities);
    const margins = hasScanMargins(options.margins) && adjustable ? options.margins : undefined;
    const strip = adjustable ? options.strip : undefined;
    const settingsError = scanSettingsError({ ...capabilities, margins }, options);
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
          ...(options.duplex
            ? ['--duplex=yes']
            : options.singleSided && capabilities.duplex
              ? ['--duplex=no']
              : []),
          '--resolution',
          String(options.resolution),
          '--mode',
          options.color,
          // Apply the exact area checked above, after source/resolution/mode.
          ...(capabilities.acquisitionArea
            ? geometry(capabilities.acquisitionArea, margins, strip)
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
