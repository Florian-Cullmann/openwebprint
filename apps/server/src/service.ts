import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  unlink,
  rm,
  readdir,
  chmod,
  rename,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  BlankPageCheck,
  Device,
  DeviceInput,
  DeviceUpdate,
  DuplexPairing,
  JobPage,
  Mode,
  PrintOptions,
  ScanOptions,
  ScanPage,
  Snapshot,
} from '@openwebprint/shared';
import {
  ACTUAL_SIZE_UNSUPPORTED,
  DEFAULT_PRINT_SCALING,
  MAX_SCAN_PAGES,
  SCAN_MARGINS_ERROR,
  SCAN_MARGINS_UNSUPPORTED,
  hasScanMargins,
  singleSidedFeeder,
  pairDuplexPages,
  renameScanSchema,
  scanAreaWithin,
  supportsScanMargins,
  type ScanMargins,
  type ScanSources,
} from '@openwebprint/shared';
import { AppError, missingDevice, storageError, STORAGE_FULL_AFTER_PRINT } from './errors.js';
import {
  Store,
  publicJob,
  storedScanPages,
  type JobPageOptions,
  type StoredJob,
  type StoredScanPage,
} from './store.js';
import type { AcquisitionOptions, Provider } from './providers/types.js';
import { demoDevices } from './providers/demo.js';
import {
  normalizeDocument,
  selectPrintPages,
  exportScanPages,
  checkBlankPage,
  renderScanPage,
  SCAN_THUMBNAIL_SIZE,
  validateScanImage,
} from './documents.js';
import { ScannerCapabilities } from './scan-capabilities.js';
import {
  measureAndCheck,
  measureScanFrame,
  measuringColor,
  measuringResolution,
  retried,
} from './scan-margins.js';
import { expired, retentionPolicy } from './retention.js';
import { ScanExports } from './scan-export.js';

type Recovery = NonNullable<StoredJob['scanRecovery']>;
const terminal = new Set(['completed', 'canceled', 'failed', 'awaiting-review']);
const DEVICE_STATUS_TTL = 5000;
const BLANK_PAGE_BATCH_SIZE = 4;
// CUPS queue names and IPP hosts are case-insensitive. SANE IDs and IPP paths are opaque.
function destinationKey({ kind, address }: DeviceInput) {
  if (kind === 'printer' && /^(cups|winspool):\/\//.test(address)) return address.toLowerCase();
  if (kind === 'printer' && /^ipps?:\/\//i.test(address) && URL.canParse(address)) {
    const url = new URL(address);
    return `${url.protocol}//${url.hostname.toLowerCase()}:${url.port || '631'}${url.pathname || '/'}`;
  }
  return address;
}
// Version the key when the thumbnail format changes. Original page paths
// are immutable; document revision/order must not invalidate unchanged pages.
function thumbnailName(page: StoredScanPage) {
  const crop = page.crop;
  const key = [
    'png-v1',
    SCAN_THUMBNAIL_SIZE,
    page.id,
    page.path,
    page.rotation,
    crop && [crop.x, crop.y, crop.width, crop.height],
  ];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex') + '.png';
}
type DeviceState = Pick<Snapshot, 'devices' | 'warnings' | 'devicesCheckedAt'>;
const remove = async (path?: string) => {
  if (path)
    await unlink(path).catch((error) => {
      if (error.code !== 'ENOENT')
        throw new AppError(
          500,
          'Could not remove a document file. Check file permissions and try again.',
        );
    });
};
export class Service {
  readonly filesDir: string;
  private tasks = new Set<Promise<void>>();
  private activeJobs = new Set<string>();
  // SQLite can run out of space even when external scan storage is writable.
  // Keep the final state readable and retry the metadata write after space is freed.
  private deferredStorageUpdates = new Map<string, StoredJob>();
  private configuring = new Map<string, Set<string>>(); // Device ID -> reserved destinations.
  private deviceUsers = new Map<string, number>();
  private activeScanners = new Set<string>();
  private activeScans = new Map<string, { controller: AbortController; task: Promise<void> }>();
  private polling?: Promise<void>;
  private deviceCache?: { result: Promise<DeviceState>; expiresAt: number };
  private deviceInspections = new Set<Promise<DeviceState>>();
  private scannerCapabilities: ScannerCapabilities;
  readonly scanExports: ScanExports;
  private thumbnailTasks = new Map<string, Promise<Buffer>>();
  private removingFiles = new Set<string>();
  private checkingBlankPages = false;
  constructor(
    readonly store: Store,
    readonly mode: Mode,
    readonly provider: Provider,
    private scanDirectory = join(store.directory, 'files'),
  ) {
    this.filesDir = join(store.directory, 'files');
    this.scanExports = new ScanExports(store, mode, this.activeJobs);
    this.scannerCapabilities = new ScannerCapabilities(store, mode, provider);
  }
  async initialize() {
    await mkdir(this.filesDir, { recursive: true, mode: 0o700 });
    for (const job of this.store.jobs(this.mode)) {
      if (!terminal.has(job.status) && (job.kind === 'scan' || !job.externalId)) {
        job.status = job.scanRecovery?.manualDuplex
          ? 'awaiting-review'
          : job.kind === 'scan'
            ? job.hasFile
              ? 'completed'
              : 'failed'
            : 'unknown';
        job.error =
          'The server restarted during this operation. Check the device before trying again.';
        if (job.scanWorkPath) await rm(job.scanWorkPath, { recursive: true, force: true });
        job.scanWorkPath = undefined;
        if (!job.hasFile && !job.scanRecovery) await this.removeFiles(job);
        this.store.putJob(job);
      }
      if (job.kind === 'scan' && job.hasFile) await this.pruneThumbnails(job, true);
    }
    await this.expireFiles();
  }
  setScanDirectory(path: string) {
    this.scanDirectory = path;
  }
  async seedDemo() {
    if (this.mode !== 'demo' || this.store.setting('demo-seeded')) return;
    for (const input of demoDevices) await this.addDevice(input);
    this.store.set('demo-seeded', 'true');
  }
  expireFiles(): Promise<void> {
    // Share overlapping cleanup passes and drain them before shutdown/mode transitions.
    this.cleanup ??= this.cleanupFiles().finally(() => {
      this.cleanup = undefined;
    });
    return this.cleanup;
  }
  private cleanup?: Promise<void>;
  private async cleanupFiles() {
    for (const { id } of this.store.jobs(this.mode)) {
      const job = this.store.job(id, this.mode);
      if (
        job &&
        !this.activeJobs.has(job.id) &&
        !this.deferredStorageUpdates.has(job.id) &&
        (terminal.has(job.status) || (job.kind === 'print' && job.status === 'unknown')) &&
        expired(job, retentionPolicy(this.store)) &&
        (job.hasFile || job.scanRecovery || job.scanWorkPath)
      ) {
        // Lock synchronously before filesystem awaits so an edit/append cannot race deletion.
        this.activeJobs.add(job.id);
        try {
          await this.removeFiles(job);
          const current = this.store.job(job.id, this.mode);
          if (current) {
            this.clearFileReferences(current);
            this.store.putJob(current);
          }
        } finally {
          this.activeJobs.delete(job.id);
        }
      }
    }
  }
  publicJob(job: StoredJob) {
    const deferred = this.deferredStorageUpdates.get(job.id);
    return publicJob(
      deferred?.kind === 'print'
        ? { ...deferred, status: 'unknown', error: STORAGE_FULL_AFTER_PRINT }
        : (deferred ?? job),
      retentionPolicy(this.store),
    );
  }
  availableJob(id: string) {
    const job = this.job(id);
    if (!job.hasFile || expired(job, retentionPolicy(this.store)))
      throw new AppError(
        410,
        'This document has expired or was deleted. Upload it again or create a new scan.',
      );
    return job;
  }
  private thumbnailDirectory(id: string) {
    return join(this.filesDir, `${id}.thumbnails`);
  }
  scanThumbnail(id: string, pageId?: string): Promise<Buffer> {
    const job = this.job(id);
    if (job.kind !== 'scan' || !job.hasFile || this.removingFiles.has(id))
      throw new AppError(404, 'Page unavailable.');
    this.availableJob(id);
    const pages = storedScanPages(job);
    const page = pageId ? pages.find((page) => page.id === pageId) : pages[0];
    if (!page) throw new AppError(404, 'Page unavailable.');
    const name = thumbnailName(page);
    const key = `${id}/${name}`;
    const existing = this.thumbnailTasks.get(key);
    if (existing) return existing;
    const directory = this.thumbnailDirectory(id);
    const task = (async () => {
      const path = join(directory, name);
      try {
        return await readFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const { image } = await renderScanPage(page, true, true);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, image, { mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await remove(temporary);
      }
      return image;
    })().finally(() => this.thumbnailTasks.delete(key));
    this.thumbnailTasks.set(key, task);
    return task;
  }
  private async drainThumbnails(id: string) {
    await Promise.allSettled(
      [...this.thumbnailTasks].filter(([key]) => key.startsWith(`${id}/`)).map(([, task]) => task),
    );
  }
  private async pruneThumbnails(job: StoredJob, removeTemporary = false) {
    // Publication already exposes the new pages. Drain old requests before
    // pruning so they cannot recreate obsolete variants after cleanup.
    await this.drainThumbnails(job.id);
    const directory = this.thumbnailDirectory(job.id);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const retained = new Set(storedScanPages(job).map(thumbnailName));
    await Promise.all(
      names
        // New requests may be writing valid variants after publication. Only
        // startup, before requests are accepted, can discard temporary files.
        .filter(
          (name) =>
            (name.endsWith('.png') && !retained.has(name)) ||
            (removeTemporary && name.endsWith('.tmp')),
        )
        .map((name) => remove(join(directory, name))),
    );
  }
  device(id: string) {
    const device = this.store.device(id, this.mode);
    if (!device) throw missingDevice();
    return device;
  }
  private assertNotConfiguring(id: string) {
    if (this.configuring.has(id))
      throw new AppError(409, 'Device configuration is in progress. Try again when it finishes.');
  }
  // Cover asynchronous preflight too, before a print has a persisted job to lock it.
  private async useDevice<T>(id: string, operation: () => Promise<T>): Promise<T> {
    this.assertNotConfiguring(id);
    this.deviceUsers.set(id, (this.deviceUsers.get(id) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const remaining = this.deviceUsers.get(id)! - 1;
      if (remaining) this.deviceUsers.set(id, remaining);
      else this.deviceUsers.delete(id);
    }
  }
  async addDevice(input: DeviceInput) {
    const existing = this.store.devices(this.mode).find((d) => d.address === input.address);
    if (existing) {
      this.assertNotConfiguring(existing.id);
      if (existing.kind === 'scanner')
        await this.useDevice(existing.id, () => this.scannerCapabilities.warm(existing));
      return existing;
    }
    return this.configureDestination(input, randomUUID(), false);
  }
  async updateDevice(id: string, { previous, name, location, address }: DeviceUpdate) {
    const device = this.device(id);
    this.assertNotConfiguring(id);
    if (
      previous.name !== device.name ||
      previous.location !== device.location ||
      previous.address !== device.address
    )
      throw new AppError(
        409,
        'This device has changed. Reopen the editor to see its current settings.',
      );
    if (device.address !== address) {
      this.assertDestinationIdle(id);
      return this.configureDestination({ name, location, address, kind: device.kind }, id, true);
    }
    const updated = { ...device, name, location };
    this.store.putDevice(updated);
    this.deviceCache = undefined;
    return updated;
  }
  private async configureDestination(input: DeviceInput, id: string, replacing: boolean) {
    if (this.mode === 'demo' && !input.address.startsWith('demo://'))
      throw new AppError(
        400,
        'Only demo:// devices are allowed in demo mode. Remove demo data and start setup to use real devices.',
      );
    if (this.mode === 'hardware' && input.address.startsWith('demo://'))
      throw new AppError(400, 'Demo addresses can only be used in demo mode.');
    const key = destinationKey(input);
    this.assertDestinationAvailable(key, id);
    const destinations = new Set([key]);
    this.configuring.set(id, destinations);
    try {
      const device = await this.provider.add(input, id, {
        replacing,
        reserveQueue: (queue) => {
          const alias = `cups://${queue.toLowerCase()}`;
          this.assertDestinationAvailable(alias, id);
          destinations.add(alias);
        },
      });
      this.store.putDevice(device);
      this.deviceCache = undefined;
      if (device.kind === 'scanner') {
        if (replacing) {
          this.scannerCapabilities.invalidate(id);
          this.store.deleteSetting(this.marginsKey(id));
        }
        await this.scannerCapabilities.warm(device);
      }
      return device;
    } finally {
      this.configuring.delete(id);
    }
  }
  private assertDestinationAvailable(key: string, id: string) {
    const configured = this.store
      .devices(this.mode)
      .some(
        (other) =>
          other.id !== id &&
          (destinationKey(other) === key ||
            (other.provider === 'cups' &&
              other.target &&
              key === `cups://${other.target.toLowerCase()}`)),
      );
    const reserved = [...this.configuring].some(
      ([owner, destinations]) => owner !== id && destinations.has(key),
    );
    if (configured || reserved)
      throw new AppError(409, 'This destination is already configured or being added.');
  }
  private assertDestinationIdle(id: string) {
    if (this.deviceUsers.has(id) || this.activeScanners.has(id))
      throw new AppError(409, 'The device is in use. Try again when the operation finishes.');
    this.assertNoActiveDeviceJobs(id);
  }
  private assertNoActiveDeviceJobs(id: string) {
    if (this.store.jobPage(this.mode, { deviceId: id, filter: 'active', limit: 1 }).length)
      throw new AppError(409, 'This device still has active or unconfirmed jobs.');
  }
  deleteDevice(id: string) {
    this.device(id);
    this.assertNotConfiguring(id);
    this.assertNoActiveDeviceJobs(id);
    if (this.activeScanners.has(id)) throw new AppError(409, 'This scanner is already in use.');
    this.store.deleteDevice(id, this.mode);
    this.scannerCapabilities.invalidate(id);
    this.store.deleteSetting(this.marginsKey(id));
    this.deviceCache = undefined;
  }
  private deviceState(): Promise<DeviceState> {
    if (this.deviceCache && Date.now() < this.deviceCache.expiresAt) return this.deviceCache.result;
    const result = this.inspectDevices();
    // Pending checks stay shared even when the provider takes longer than the TTL.
    const entry = { result, expiresAt: Infinity };
    this.deviceCache = entry;
    this.deviceInspections.add(result);
    void result.then(
      () => {
        // Update only this entry: an intervening device change may have replaced it.
        entry.expiresAt = Date.now() + DEVICE_STATUS_TTL;
        this.deviceInspections.delete(result);
      },
      () => {
        if (this.deviceCache === entry) this.deviceCache = undefined;
        this.deviceInspections.delete(result);
      },
    );
    return result;
  }
  private async inspectDevices(): Promise<DeviceState> {
    const warnings: string[] = [];
    const devices = await Promise.all(
      this.store.devices(this.mode).map(async (device) => {
        try {
          return await this.provider.inspect(device);
        } catch {
          warnings.push(`${device.name}: Unable to determine device status.`);
          return {
            ...device,
            status: 'unknown' as const,
            capabilities: undefined,
            detail: 'Unable to determine device status.',
          };
        }
      }),
    );
    return { devices, warnings, devicesCheckedAt: new Date(Date.now()).toISOString() };
  }
  async snapshot(): Promise<Snapshot> {
    return {
      ...(await this.deviceState()),
      jobs: this.store.jobPage(this.mode, { limit: 200 }).map((job) => this.publicJob(job)),
      mode: this.mode,
    };
  }
  listJobs(options: JobPageOptions): JobPage {
    const rows = this.store.jobPage(this.mode, { ...options, limit: options.limit + 1 });
    const jobs = rows.slice(0, options.limit).map((job) => this.publicJob(job));
    const last = jobs.at(-1);
    return {
      jobs,
      ...this.store.jobStats(this.mode, options),
      ...(rows.length > options.limit && last
        ? {
            nextCursor: Buffer.from(
              JSON.stringify({
                createdAt: last.createdAt,
                id: last.id,
                mode: this.mode,
                kind: options.kind,
                filter: options.filter ?? 'all',
                search: options.search ?? '',
                deviceId: options.deviceId,
                status: options.status,
                from: options.from,
                until: options.until,
              }),
            ).toString('base64url'),
          }
        : {}),
    };
  }
  private createJob(
    device: Device,
    kind: 'print' | 'scan',
    title: string,
    options: PrintOptions | ScanOptions,
  ): StoredJob {
    const now = new Date().toISOString();
    return {
      id: randomUUID(),
      deviceId: device.id,
      deviceName: device.name,
      kind,
      title,
      options,
      status: 'queued',
      createdAt: now,
      updatedAt: now,
      mode: this.mode,
      hasFile: false,
    };
  }
  private assertDeviceAddress(device: Device, expectedAddress?: string | null) {
    if (expectedAddress !== undefined && expectedAddress !== device.address)
      throw new AppError(409, 'The device address changed. Review the destination and try again.');
  }
  async print(
    deviceId: string,
    data: Buffer,
    mime: string,
    name: string,
    options: PrintOptions,
    expectedAddress?: string | null,
  ) {
    return this.useDevice(deviceId, () =>
      this.submitPrint(
        deviceId,
        () => normalizeDocument(data, mime, options.scaling),
        name,
        options,
        expectedAddress,
      ),
    );
  }
  async document(id: string, revision?: string) {
    const job = this.availableJob(id);
    if (!job.filePath)
      throw new AppError(
        410,
        'This document has expired or was deleted. Upload it again or create a new scan.',
      );
    if (revision !== undefined && revision !== job.scanRevision)
      throw new AppError(
        409,
        'This scan has changed. Close this dialog and reopen it to review the latest document.',
      );
    try {
      return await readFile(job.filePath);
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw new AppError(
          410,
          'This document is no longer available. Upload it again or create a new scan.',
        );
      throw new AppError(
        503,
        'Cannot read the saved document. Check document storage permissions.',
      );
    }
  }
  async printSaved(
    id: string,
    deviceId: string,
    options: PrintOptions,
    revision?: string,
    expectedAddress?: string,
  ) {
    const source = this.store.job(id, this.mode);
    if (!source)
      throw new AppError(
        404,
        'The saved document was deleted or is unavailable in this mode. Upload it again or create a new scan.',
      );
    if (source.kind === 'scan' && source.status !== 'completed')
      throw new AppError(409, 'Wait for the scan to finish before printing it.');
    if (source.kind === 'scan' && revision !== source.scanRevision)
      throw new AppError(
        409,
        'This scan has changed. Close this dialog and reopen it to review the latest document.',
      );
    // Read a private snapshot before awaiting printer inspection. Deletion/expiration may
    // then remove the source, but can neither alter this submission nor resurrect it.
    return this.useDevice(deviceId, async () => {
      const data = await this.document(id, revision);
      // Retained PDFs were already normalized or exported internally; the upload
      // size limit must not prevent printing a larger, server-generated scan.
      return this.submitPrint(deviceId, async () => data, source.title, options, expectedAddress);
    });
  }
  private async submitPrint(
    deviceId: string,
    document: () => Promise<Buffer>,
    name: string,
    options: PrintOptions,
    expectedAddress?: string | null,
  ) {
    let device = this.store.device(deviceId, this.mode);
    if (!device)
      throw new AppError(
        404,
        'This printer is no longer available. Select another printer or add one on the Devices page.',
      );
    if (device.kind !== 'printer') throw new AppError(400, 'The selected device is not a printer.');
    this.assertDeviceAddress(device, expectedAddress);
    device = await this.provider.inspect(device);
    if (device.status === 'offline')
      throw new AppError(
        409,
        'This printer is offline. Check its connection or select another printer.',
      );
    const caps = device.capabilities;
    if (!caps)
      throw new AppError(409, 'Unable to retrieve print options. Check the printer connection.');
    if (!caps.sides)
      throw new AppError(
        409,
        'Unable to retrieve supported print sides. Check the printer connection.',
      );
    if (!caps.colorModes)
      throw new AppError(
        409,
        'Unable to retrieve supported print color modes. Check the printer connection.',
      );
    if (
      !caps.colorModes.includes(options.color) ||
      !caps.sides.includes(options.sides) ||
      !caps.media.includes(options.media)
    ) {
      throw new AppError(400, 'This device does not support the selected print options.');
    }
    const scaling = options.scaling ?? DEFAULT_PRINT_SCALING;
    if (scaling === 'actual-size' && !caps.printScaling?.includes(scaling))
      throw new AppError(409, ACTUAL_SIZE_UNSUPPORTED);
    const normalized = await selectPrintPages(await document(), options);
    const title = name.replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 120) || 'Document';
    const job = this.createJob(device, 'print', title, { ...options, scaling });
    const filePath = join(this.filesDir, `${job.id}.pdf`);
    job.filePath = filePath;
    try {
      await writeFile(filePath, normalized, { mode: 0o600, flag: 'wx' });
      job.hasFile = true;
      this.store.putJob(job);
    } catch (error) {
      // Nothing has been submitted to CUPS yet. Remove an incomplete PDF.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        await rm(filePath, { force: true }).catch(() => {});
      throw error;
    }
    this.activeJobs.add(job.id);
    try {
      // The PDF already contains the selection. Providers must not filter it again.
      const providerOptions = { ...options, scaling };
      delete providerOptions.pageRanges;
      delete providerOptions.pageParity;
      job.externalId = await this.provider.print(device, job.filePath, title, providerOptions);
    } catch (e) {
      // A transport failure may happen after CUPS accepted the job: never auto-retry.
      job.status = 'unknown';
      job.error = e instanceof Error ? e.message : 'Print submission failed.';
    } finally {
      this.activeJobs.delete(job.id);
      job.updatedAt = new Date().toISOString();
    }
    this.finishJob(job);
    return this.publicJob(job);
  }
  async scanSources(deviceId: string, source?: string, refresh = false) {
    const device = this.device(deviceId);
    if (device.kind !== 'scanner') throw new AppError(400, 'The selected device is not a scanner.');
    if (this.activeScanners.has(deviceId))
      throw new AppError(409, 'This scanner is already in use.');
    return this.useDevice(deviceId, async () => {
      const sources = await this.scannerCapabilities.get(device, source, refresh);
      return this.withMargins(device, source, sources);
    });
  }
  // Edges to skip are stored per scanner and paper source, keyed like the
  // capability cache, and applied to every acquisition from that source.
  private marginsKey(id: string) {
    return `scan-margins:${this.mode}:${id}`;
  }
  private savedMargins(id: string): Record<string, ScanMargins> {
    try {
      const value = JSON.parse(this.store.setting(this.marginsKey(id)) ?? 'null');
      if (value?.version === 1 && typeof value.entries === 'object' && value.entries !== null)
        return value.entries;
    } catch {
      // Damaged settings are treated as no skipped edges.
    }
    return {};
  }
  private scanMargins(device: Device, source?: string): ScanMargins | undefined {
    const margins = this.savedMargins(device.id)[JSON.stringify(source ?? null)];
    return hasScanMargins(margins) ? margins : undefined;
  }
  // Saved edges are reported, and applied by the provider, only while the
  // source can skip them. They are kept, so they return with that ability.
  private withMargins(device: Device, source: string | undefined, sources: ScanSources) {
    const margins = supportsScanMargins(sources) && this.scanMargins(device, source);
    return margins ? { ...sources, margins } : sources;
  }
  async setScanMargins(
    deviceId: string,
    source: string | undefined,
    margins: ScanMargins,
    expectedAddress?: string,
  ) {
    const device = this.device(deviceId);
    if (device.kind !== 'scanner') throw new AppError(400, 'The selected device is not a scanner.');
    this.assertDeviceAddress(device, expectedAddress);
    return this.useDevice(deviceId, async () => {
      const sources = await this.scannerCapabilities.get(device, source);
      // Deletion can complete while the scanner's settings are being read.
      this.device(deviceId);
      if (hasScanMargins(margins)) {
        if (!supportsScanMargins(sources)) throw new AppError(409, SCAN_MARGINS_UNSUPPORTED);
        if (!scanAreaWithin(sources.acquisitionArea, margins))
          throw new AppError(400, SCAN_MARGINS_ERROR);
      }
      const entries = this.savedMargins(device.id);
      const key = JSON.stringify(source ?? null);
      if (hasScanMargins(margins)) entries[key] = margins;
      else delete entries[key];
      if (Object.keys(entries).length)
        this.store.set(this.marginsKey(device.id), JSON.stringify({ version: 1, entries }));
      else this.store.deleteSetting(this.marginsKey(device.id));
      return this.withMargins(device, source, sources);
    });
  }
  // Scans the empty glass (or a blank sheet in a feeder) without skipped edges and
  // measures its dark frame. On a flatbed the suggested margins are then checked
  // with short test scans, raising an edge the scanner did not skip; a feeder
  // would need another sheet for each check. Nothing is saved.
  async measureScanMargins(deviceId: string, source?: string, expectedAddress?: string) {
    this.assertNotConfiguring(deviceId);
    const device = this.device(deviceId);
    if (device.kind !== 'scanner') throw new AppError(400, 'The selected device is not a scanner.');
    this.assertDeviceAddress(device, expectedAddress);
    if (this.activeScanners.has(deviceId))
      throw new AppError(409, 'This scanner is already in use.');
    this.activeScanners.add(deviceId);
    let directory: string | undefined;
    try {
      const capabilities = await this.scannerCapabilities.get(device, source);
      if (!supportsScanMargins(capabilities)) throw new AppError(409, SCAN_MARGINS_UNSUPPORTED);
      const folder = (directory = await mkdtemp(join(tmpdir(), 'owp-margins-')));
      const feeder = !!capabilities.sources.find((entry) => entry.name === source)?.feeder;
      let count = 0;
      return await measureAndCheck(capabilities.acquisitionArea, !feeder, async (options, area) => {
        const path = join(folder, `scan-${++count}.png`);
        await retried(() =>
          this.provider.scan(
            device,
            path,
            {
              resolution: measuringResolution(capabilities),
              color: measuringColor(capabilities),
              ...(source ? { source } : {}),
              ...options,
            },
            1,
          ),
        );
        return measureScanFrame(path, area);
      });
    } finally {
      this.activeScanners.delete(deviceId);
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
  scanBacks(id: string, revision: string) {
    const job = this.job(id);
    const recovery = this.pendingRecovery(job, revision);
    const draft = recovery.manualDuplex;
    if (!draft || recovery.pages.length !== draft.frontCount)
      throw new AppError(409, 'This recovery changed. Reopen the scan before trying again.');
    return this.acquire(job, job.options as ScanOptions, draft.deviceAddress, 'backs');
  }
  scan(
    deviceId: string,
    options: ScanOptions,
    jobId?: string,
    expectedAddress?: string,
    manualDuplex = false,
  ) {
    const device = this.device(deviceId);
    const job = jobId
      ? this.job(jobId)
      : this.createJob(device, 'scan', 'Scan · ' + new Date().toLocaleDateString('en-GB'), options);
    if (jobId) {
      if (job.scanRecovery)
        throw new AppError(409, 'Keep or discard recoverable pages before scanning again.');
      this.editableScan(job);
      if (job.deviceId !== deviceId)
        throw new AppError(400, 'Use the original scanner to add pages.');
    }
    if (manualDuplex && (!options.batch || options.duplex || !singleSidedFeeder(options.source)))
      throw new AppError(400, 'Choose a single-sided feeder source for manual two-sided scanning.');
    return this.acquire(job, options, expectedAddress, manualDuplex ? 'fronts' : undefined);
  }
  private acquire(
    job: StoredJob,
    options: ScanOptions,
    expectedAddress?: string,
    pass?: 'fronts' | 'backs',
  ) {
    const deviceId = job.deviceId;
    this.assertNotConfiguring(deviceId);
    const device = this.device(deviceId);
    if (device.kind !== 'scanner') throw new AppError(400, 'The selected device is not a scanner.');
    this.assertDeviceAddress(device, expectedAddress);
    if (this.activeScanners.has(deviceId))
      throw new AppError(409, 'This scanner is already in use.');
    const remaining = MAX_SCAN_PAGES - storedScanPages(job).length;
    const pageLimit =
      pass === 'fronts'
        ? Math.floor(remaining / 2)
        : remaining - (job.scanRecovery?.pages.length ?? 0);
    if (pageLimit < 1)
      throw new AppError(
        400,
        pass === 'fronts'
          ? 'Manual two-sided scanning needs room for at least one front and one back.'
          : `A scan can contain at most ${MAX_SCAN_PAGES} pages.`,
      );
    if (pass && job.hasFile) job.scanRevision ??= job.updatedAt;
    job.options = options;
    if (pass === 'backs') job.scanRecovery!.revision = randomUUID();
    this.prepareScan(job, pass === 'backs' ? job.scanRecovery!.directory : undefined);
    this.activeScanners.add(deviceId);
    const controller = new AbortController();
    const margins = this.scanMargins(device, options.source);
    const acquisition = {
      ...options,
      ...(margins && { margins }),
      ...(pass && { singleSided: true }),
    };
    const task = this.performScan(
      job,
      device,
      acquisition,
      pageLimit,
      controller.signal,
      pass,
    ).finally(() => {
      this.activeScans.delete(job.id);
      this.activeScanners.delete(deviceId);
      this.activeJobs.delete(job.id);
      this.tasks.delete(task);
    });
    this.activeScans.set(job.id, { controller, task });
    this.tasks.add(task);
    return this.publicJob(job);
  }
  private prepareScan(job: StoredJob, workParent?: string) {
    job.scanDirectory ??= join(
      dirname(job.filePath ?? join(this.scanDirectory, `${job.id}.pdf`)),
      `${job.id}.pages`,
    );
    job.scanWorkPath = join(workParent ?? job.scanDirectory, randomUUID());
    job.status = 'processing';
    job.error = undefined;
    this.store.putJob(job);
    this.activeJobs.add(job.id);
  }
  private editableScan(job: StoredJob) {
    this.availableJob(job.id);
    if (
      job.kind !== 'scan' ||
      !job.hasFile ||
      job.status !== 'completed' ||
      !!job.scanRecovery ||
      this.activeJobs.has(job.id) ||
      this.deferredStorageUpdates.has(job.id)
    )
      throw new AppError(409, 'Wait for a completed scan with available pages.');
  }
  private async publishScan(job: StoredJob, pages: StoredScanPage[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const filePath = join(job.scanWorkPath!, 'document.pdf');
    const previewPath = join(job.scanWorkPath!, 'preview.png');
    await exportScanPages(pages, filePath, previewPath);
    // Publication is synchronous from this check through putJob. Cancellation
    // either discards the whole new operation or observes the committed result.
    signal?.throwIfAborted();
    if (job.scanRecovery?.manualDuplex && expired(job, retentionPolicy(this.store)))
      throw new AppError(410, 'These recoverable pages have expired. Start a new scan.');
    const previousFiles = new Set([
      job.filePath,
      job.previewPath,
      ...storedScanPages(job).map((page) => page.path),
    ]);
    const published: StoredJob = {
      ...job,
      filePath,
      previewPath,
      scanPages: pages,
      scanRevision: randomUUID(),
      hasFile: true,
      status: 'completed',
      scanWorkPath: undefined,
      scanRecovery: undefined,
      updatedAt: new Date().toISOString(),
    };
    // Keep the previous revision intact until its replacement is durably stored.
    this.store.putJob(published);
    Object.assign(job, published);
    const retainedFiles = new Set([filePath, previewPath, ...pages.map((page) => page.path)]);
    const cleanup = await Promise.allSettled([
      ...[...previousFiles].filter((path) => path && !retainedFiles.has(path)).map(remove),
      this.pruneThumbnails(job),
    ]);
    // A cleanup failure must not turn a successfully saved edit into a failed request.
    if (cleanup.some((result) => result.status === 'rejected')) {
      job.error = [
        job.error,
        'The document was saved, but obsolete files could not be removed. Check scan storage permissions.',
      ]
        .filter(Boolean)
        .join(' ');
      this.finishJob(job);
    }
  }
  private async failScan(job: StoredJob, error: unknown, signal?: AbortSignal) {
    const insufficientStorage = storageError(error);
    if (job.scanWorkPath) {
      try {
        await rm(job.scanWorkPath, { recursive: true, force: true });
        job.scanWorkPath = undefined;
      } catch (cleanupError) {
        if (!insufficientStorage) throw cleanupError;
        // Keep the private path referenced so deletion/expiry can retry cleanup.
      }
    }
    job.status = job.scanRecovery?.manualDuplex
      ? 'awaiting-review'
      : job.hasFile
        ? 'completed'
        : signal?.aborted
          ? 'canceled'
          : 'failed';
    job.error = signal?.aborted
      ? job.scanRecovery?.manualDuplex
        ? 'Back scan canceled. The front pages are available in the draft.'
        : 'Scan canceled. New pages from this operation were discarded. Previously saved pages were kept.'
      : (insufficientStorage?.message ?? (error instanceof Error ? error.message : 'Scan failed.'));
    if (!job.hasFile && !job.scanRecovery) {
      try {
        await this.removeFiles(job);
      } catch (cleanupError) {
        if (!insufficientStorage) throw cleanupError;
      }
    }
    job.updatedAt = new Date().toISOString();
    this.finishJob(job);
  }
  private finishJob(job: StoredJob) {
    try {
      this.store.putJob(job);
      this.deferredStorageUpdates.delete(job.id);
      return true;
    } catch (error) {
      if (!storageError(error)) throw error;
      this.deferredStorageUpdates.set(job.id, job);
      return false;
    }
  }
  private async performScan(
    job: StoredJob,
    device: Device,
    options: AcquisitionOptions,
    pageLimit: number,
    signal: AbortSignal,
    pass?: 'fronts' | 'backs',
  ) {
    const directory = job.scanWorkPath!;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      await this.provider.scan(
        device,
        join(directory, options.batch ? 'page-%d.png' : 'page-1.png'),
        options,
        pageLimit,
        signal,
      );
      signal.throwIfAborted();
      const pages = await this.batchPages(directory, options.resolution, pageLimit, false);
      signal.throwIfAborted();
      if (pass) this.stageDuplex(job, pages, device.address, pass);
      else await this.publishScan(job, [...storedScanPages(job), ...pages], signal);
    } catch (error) {
      const failure = storageError(error) ?? error;
      const pages = signal.aborted
        ? []
        : await this.batchPages(directory, options.resolution, pageLimit, true);
      if (pages.length && !signal.aborted) {
        const message = failure instanceof Error ? failure.message : 'Scan failed.';
        if (pass) {
          this.stageDuplex(job, pages, device.address, pass, message);
          return;
        }
        job.scanRecovery = {
          revision: randomUUID(),
          baseRevision: job.scanRevision,
          directory,
          pages,
          error: message,
        };
        job.scanWorkPath = undefined;
      }
      await this.failScan(job, failure, signal);
    }
  }
  // Both ordinary feeder recovery and duplex passes retain only validated originals.
  private async batchPages(directory: string, resolution: number, limit: number, recover: boolean) {
    const pages: Recovery['pages'] = [];
    const names = await readdir(directory).catch((error) => {
      if (!recover) throw error;
      return [] as string[];
    });
    const candidates = names
      .filter((name) => /^page-[1-9]\d*\.png$/.test(name))
      .sort((a, b) => Number(a.slice(5, -4)) - Number(b.slice(5, -4)));
    if (!recover && !candidates.length)
      throw new AppError(422, 'No pages were scanned. Load paper and try again.');
    if (!recover && candidates.length > limit)
      throw new AppError(
        400,
        `A scan can contain at most ${MAX_SCAN_PAGES} pages. Existing pages were kept.`,
      );
    for (const name of candidates) {
      const number = Number(name.slice(5, -4));
      if (!Number.isSafeInteger(number) || pages.length >= limit) continue;
      const path = join(directory, name);
      try {
        await validateScanImage(path);
        await chmod(path, 0o600);
        pages.push({ id: randomUUID(), rotation: 0, path, resolution, number });
      } catch (error) {
        if (!recover) throw error;
      }
    }
    if (recover && pages.length) {
      const retained = new Set(pages.map((page) => page.path));
      await Promise.allSettled(
        names
          .filter((name) => !retained.has(join(directory, name)))
          .map((name) => rm(join(directory, name), { recursive: true, force: true })),
      );
    }
    return pages;
  }
  private stageDuplex(
    job: StoredJob,
    pages: Recovery['pages'],
    deviceAddress: string,
    pass: 'fronts' | 'backs',
    error?: string,
  ) {
    const fronts = pass === 'backs' ? job.scanRecovery : undefined;
    const recovery: Recovery = {
      revision: randomUUID(),
      baseRevision: job.scanRevision,
      directory: fronts?.directory ?? job.scanWorkPath!,
      pages: [...(fronts?.pages ?? []), ...pages],
      manualDuplex: fronts?.manualDuplex ?? {
        frontCount: pages.length,
        deviceAddress,
        frontError: error,
      },
      error: error ?? fronts?.error,
    };
    const staged: StoredJob = {
      ...job,
      scanRecovery: recovery,
      scanWorkPath: undefined,
      status: 'awaiting-review',
      updatedAt: new Date().toISOString(),
      error: recovery.error,
    };
    this.finishJob(staged);
    Object.assign(job, staged);
  }
  private pendingRecovery(job: StoredJob, revision: string) {
    const recovery = job.scanRecovery;
    if (
      this.activeJobs.has(job.id) ||
      this.deferredStorageUpdates.has(job.id) ||
      !terminal.has(job.status)
    )
      throw new AppError(409, 'Wait for the current scan operation to finish.');
    if (!recovery || recovery.revision !== revision || recovery.baseRevision !== job.scanRevision)
      throw new AppError(409, 'This recovery changed. Reopen the scan before trying again.');
    if (expired(job, retentionPolicy(this.store)))
      throw new AppError(410, 'These recoverable pages have expired. Start a new scan.');
    return recovery;
  }
  duplexPreview(id: string, revision: string, pageId: string) {
    const job = this.job(id);
    const recovery = job.scanRecovery;
    if (
      !recovery?.manualDuplex ||
      expired(job, retentionPolicy(this.store)) ||
      recovery.revision !== revision
    )
      throw new AppError(404, 'Page unavailable.');
    const page = recovery.pages.find((page) => page.id === pageId);
    if (!page) throw new AppError(404, 'Page unavailable.');
    return page;
  }
  resolveRecovery(
    id: string,
    revision: string,
    action: 'keep' | 'discard' | 'discard-backs',
    pairing?: DuplexPairing,
  ) {
    const job = this.job(id);
    const recovery = this.pendingRecovery(job, revision);
    const draft = recovery.manualDuplex;
    let pages: StoredScanPage[] = recovery.pages;
    if (action === 'keep' && draft) {
      const fronts = pages.slice(0, draft.frontCount);
      const backs = pages.slice(draft.frontCount);
      if (!pairing || (fronts.length !== backs.length && !pairing.acceptUnmatched))
        throw new AppError(409, 'Review and accept the unmatched pages before saving.');
      pages = pairDuplexPages(fronts, backs, pairing.reverse).flatMap(({ front, back }) => [
        ...(front ? [front] : []),
        ...(back ? [{ ...back, rotation: pairing.rotation }] : []),
      ]);
    }
    this.activeJobs.add(id);
    const task = (async () => {
      if (action === 'discard-backs') {
        if (!draft || recovery.pages.length <= draft.frontCount)
          throw new AppError(409, 'This recovery changed. Reopen the scan before trying again.');
        const backDirectory = dirname(recovery.pages[draft.frontCount].path);
        // Only a second-pass work directory can be removed as a unit.
        if (dirname(backDirectory) !== recovery.directory)
          throw new AppError(409, 'This recovery changed. Reopen the scan before trying again.');
        job.scanRecovery = {
          ...recovery,
          revision: randomUUID(),
          pages: recovery.pages.slice(0, draft.frontCount),
          error: draft.frontError,
        };
        job.error = draft.frontError;
        job.updatedAt = new Date().toISOString();
        this.store.putJob(job);
        await rm(backDirectory, { recursive: true, force: true });
      } else if (action === 'discard') {
        await rm(recovery.directory, { recursive: true, force: true });
        job.scanRecovery = undefined;
        job.updatedAt = new Date().toISOString();
        if (draft) {
          job.status = job.hasFile ? 'completed' : 'canceled';
          job.error = undefined;
        }
        if (!job.hasFile) await this.removeFiles(job);
        this.store.putJob(job);
      } else {
        const work = join(job.scanDirectory!, randomUUID());
        const previousStatus = job.status;
        job.scanWorkPath = work;
        job.status = 'processing';
        this.store.putJob(job);
        try {
          // Revalidate retained images before publication, including after restart.
          for (const page of recovery.pages) await validateScanImage(page.path);
          await mkdir(work, { recursive: true, mode: 0o700 });
          job.error = recovery.error
            ? `Acquisition incomplete. Kept ${recovery.pages.length} recovered pages. ${recovery.error}`
            : undefined;
          await this.publishScan(job, [...storedScanPages(job), ...pages]);
        } catch (error) {
          // Cleanup diagnostics after a durable publication cannot roll it back.
          if (!job.scanRecovery) return this.publicJob(job);
          await rm(work, { recursive: true, force: true });
          job.scanWorkPath = undefined;
          job.status = previousStatus;
          job.error = recovery.error;
          this.finishJob(job);
          // Publication failed: the previous PDF, revision and recovery remain intact.
          throw error;
        }
      }
      return this.publicJob(job);
    })().finally(() => this.activeJobs.delete(id));
    const tracked = task
      .then(
        () => {},
        () => {},
      )
      .finally(() => this.tasks.delete(tracked));
    this.tasks.add(tracked);
    return task;
  }
  renameScan(id: string, input: { title: string; previousTitle: string }) {
    const { title, previousTitle } = renameScanSchema.parse(input);
    const job = this.job(id);
    if (job.kind !== 'scan') throw new AppError(400, 'Only scans can be renamed.');
    if (this.activeJobs.has(id) || this.deferredStorageUpdates.has(id) || !terminal.has(job.status))
      throw new AppError(409, 'Wait for the scan operation to finish before renaming.');
    if (job.title !== previousTitle)
      throw new AppError(409, 'This scan title changed. Reopen it before renaming.');
    if (job.title !== title) {
      // Legacy page revisions use updatedAt. Metadata edits must not invalidate them.
      if (job.hasFile) job.scanRevision ??= job.updatedAt;
      job.title = title;
      job.customTitle = true;
      job.updatedAt = new Date().toISOString();
      this.store.putJob(job);
    }
    return this.publicJob(job);
  }
  private checkScanRevision(job: StoredJob, revision: string) {
    if (revision !== (job.scanRevision ?? job.updatedAt))
      throw new AppError(409, 'This scan changed. Reopen it before editing.');
  }
  async blankPages(id: string, revision: string, offset: number, signal: AbortSignal) {
    const currentScan = () => {
      const job = this.job(id);
      this.editableScan(job);
      this.checkScanRevision(job, revision);
      return job;
    };
    const pages = storedScanPages(currentScan()).slice(offset, offset + BLANK_PAGE_BATCH_SIZE);
    if (this.checkingBlankPages)
      throw new AppError(429, 'A blank page check is already running. Try again shortly.');
    this.checkingBlankPages = true;
    try {
      const checked: BlankPageCheck[] = [];
      for (const page of pages) {
        signal.throwIfAborted();
        const suggestedAt = await checkBlankPage(page, signal);
        currentScan();
        checked.push({ id: page.id, suggestedAt });
      }
      return checked;
    } catch (error) {
      // Edits, deletion or expiry can retire a file while a read is in flight.
      signal.throwIfAborted();
      currentScan();
      throw error;
    } finally {
      this.checkingBlankPages = false;
    }
  }
  previewScanPage(id: string, pageId: string, revision?: string) {
    const job = this.job(id);
    if (job.kind !== 'scan' || !job.hasFile) throw new AppError(404, 'Page unavailable.');
    this.availableJob(id);
    if (revision !== undefined) this.checkScanRevision(job, revision);
    const page = storedScanPages(job).find((page) => page.id === pageId);
    if (!page) throw new AppError(404, 'Page unavailable.');
    return page;
  }
  editScan(id: string, revision: string, pages: ScanPage[]) {
    const job = this.job(id);
    this.editableScan(job);
    const originals = storedScanPages(job);
    this.checkScanRevision(job, revision);
    if (
      pages.length === 0 ||
      new Set(pages.map((page) => page.id)).size !== pages.length ||
      pages.some((page) => !originals.some((original) => original.id === page.id))
    )
      throw new AppError(400, 'Keep at least one scanned page and include each page at most once.');
    const updated = pages.map((page) => ({
      ...originals.find((original) => original.id === page.id)!,
      rotation: page.rotation,
      crop: page.crop,
    }));
    this.prepareScan(job);
    const task = (async () => {
      try {
        await mkdir(job.scanWorkPath!, { recursive: true, mode: 0o700 });
        await this.publishScan(job, updated);
      } catch (error) {
        await this.failScan(job, error);
        throw error;
      } finally {
        this.activeJobs.delete(job.id);
      }
    })();
    // Track the work without an unhandled rejection during shutdown.
    const tracked = task.catch(() => {}).finally(() => this.tasks.delete(tracked));
    this.tasks.add(tracked);
    return task.then(() => this.publicJob(job));
  }
  async removeFiles(job: StoredJob) {
    this.removingFiles.add(job.id);
    try {
      await this.drainThumbnails(job.id);
      await rm(this.thumbnailDirectory(job.id), { recursive: true, force: true });
      await remove(job.filePath);
      await remove(job.previewPath);
      for (const page of storedScanPages(job)) await remove(page.path);
      if (job.scanDirectory) await rm(job.scanDirectory, { recursive: true, force: true });
      this.clearFileReferences(job);
    } finally {
      this.removingFiles.delete(job.id);
    }
  }
  private clearFileReferences(job: StoredJob) {
    if (job.status === 'awaiting-review') job.status = 'canceled';
    job.filePath = undefined;
    job.previewPath = undefined;
    job.scanPages = undefined;
    job.scanDirectory = undefined;
    job.scanWorkPath = undefined;
    job.scanRecovery = undefined;
    job.hasFile = false;
  }
  tick(): Promise<void> {
    this.polling ??= this.pollJobs().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }
  private async pollJobs() {
    for (const job of this.deferredStorageUpdates.values()) if (!this.finishJob(job)) break;
    await Promise.all(
      this.store
        .jobs(this.mode)
        .filter((j) => j.kind === 'print' && !terminal.has(j.status) && j.externalId)
        .map(async (job) => {
          const device = this.store.device(job.deviceId, this.mode);
          if (!device) return;
          try {
            const result = await this.provider.poll(job, device);
            job.status = result.status;
            job.error = result.error;
          } catch {
            job.status = 'unknown';
            job.error = 'Job status is currently unavailable.';
          }
          const current = this.store.job(job.id, this.mode);
          if (!current || current.status === 'canceled') return;
          current.status = job.status;
          current.error = job.error;
          current.updatedAt = new Date().toISOString();
          this.store.putJob(current);
        }),
    );
  }
  job(id: string) {
    const job = this.deferredStorageUpdates.get(id) ?? this.store.job(id, this.mode);
    if (!job) throw new AppError(404, 'Job not found.');
    return job;
  }
  async cancel(id: string) {
    const job = this.job(id);
    if (job.kind === 'scan') {
      const active = this.activeScans.get(id);
      if (active) {
        if (!terminal.has(job.status)) active.controller.abort();
        await active.task;
      } else if (!terminal.has(job.status)) {
        throw new AppError(409, 'This scan operation cannot be canceled.');
      }
      // A completed publication wins a late cancel; never overwrite its state.
      return this.publicJob(this.job(id));
    }
    if (terminal.has(job.status) || !job.externalId)
      throw new AppError(
        409,
        'This job cannot be canceled. Check unconfirmed submissions directly in the print queue.',
      );
    await this.provider.cancel(job, this.device(job.deviceId));
    const current = this.job(id);
    current.status = 'canceled';
    current.error = undefined;
    current.updatedAt = new Date().toISOString();
    this.finishJob(current);
    return this.publicJob(current);
  }
  async deleteJob(id: string) {
    const job = this.job(id);
    if (
      this.activeJobs.has(id) ||
      this.deferredStorageUpdates.has(id) ||
      (!terminal.has(job.status) && job.status !== 'unknown')
    )
      throw new AppError(409, 'Active jobs cannot be deleted.');
    this.activeJobs.add(id);
    try {
      await this.removeFiles(job);
      this.store.deleteJob(id, this.mode);
    } finally {
      this.activeJobs.delete(id);
    }
  }
  async close() {
    await this.scanExports.close();
    await this.scannerCapabilities.drain();
    await Promise.allSettled([...this.deviceInspections]);
    await Promise.all(this.tasks);
    await Promise.allSettled(this.thumbnailTasks.values());
    await this.polling;
    await this.cleanup;
    this.deferredStorageUpdates.clear();
    this.deviceCache = undefined;
  }
}
