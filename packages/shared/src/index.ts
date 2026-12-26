import { z } from 'zod';
export { resolvePrintPages, formatPrintPages } from './print-pages.js';

export const PRINT_COLOR_MODES = ['monochrome', 'color'] as const;
export const PRINT_SIDES = ['one-sided', 'two-sided-long-edge', 'two-sided-short-edge'] as const;
export const DEFAULT_PRINT_SCALING = 'fit-to-page';
export const printScalingSchema = z.enum([DEFAULT_PRINT_SCALING, 'actual-size']);
export type PrintScaling = z.infer<typeof printScalingSchema>;
export const ACTUAL_SIZE_UNSUPPORTED =
  'This printer does not report support for actual size. Choose another printer or scaling option.';
export const printOptionsSchema = z.object({
  pageRanges: z.string().max(2000).optional(),
  pageParity: z.enum(['all', 'odd', 'even']).optional(),
  // Omission still parses to a default; legacy saved job JSON can lack this field.
  scaling: printScalingSchema.default(DEFAULT_PRINT_SCALING).optional(),
  copies: z.number().int().min(1).max(99).default(1),
  color: z.enum(PRINT_COLOR_MODES).default('monochrome'),
  sides: z.enum(PRINT_SIDES).default('one-sided'),
  media: z
    .enum(['iso_a4_210x297mm', 'na_letter_8.5x11in', 'iso_a5_148x210mm'])
    .default('iso_a4_210x297mm'),
});
export const MAX_SCAN_EXPORT_DOCUMENTS = 50;
export const MAX_SCAN_EXPORT_BYTES = 100 * 1024 * 1024;
export const scanExportSchema = z
  .object({
    scans: z
      .array(z.object({ id: z.uuid(), revision: z.string().min(1).max(80) }).strict())
      .min(1)
      .max(MAX_SCAN_EXPORT_DOCUMENTS)
      .refine(
        (scans) => new Set(scans.map((scan) => scan.id)).size === scans.length,
        'Select each scan only once.',
      ),
  })
  .strict();
export type ScanExportSelection = z.infer<typeof scanExportSchema>['scans'][number];
export const MAX_SCAN_PAGES = 100;
export const MAX_SCAN_RESOLUTION = 9600;
// Per original page, before cropping/rotation; retain a bounded decoder budget.
export const MAX_SCAN_PIXELS = 80_000_000;
export const SCAN_SIZE_ERROR =
  'A scanned page exceeds the 80-megapixel limit. Choose a lower resolution or a smaller scan area on the scanner, refresh scanner settings and try again. Cropping after scanning does not reduce acquisition size.';
export const SCAN_MARGINS_ERROR = 'The skipped edges leave no area to scan. Reduce them.';
export const SCAN_MARGINS_UNSUPPORTED =
  'This paper source does not report an adjustable scan area, so its edges cannot be skipped or measured.';
// Edges skipped at acquisition, in mm, for example to keep a flatbed's dark
// frame out of every page. Applied by the provider as scan geometry.
export const MAX_SCAN_MARGIN_MM = 10;
const scanMarginMm = z.number().min(0).max(MAX_SCAN_MARGIN_MM);
export const scanMarginsSchema = z
  .object({ top: scanMarginMm, left: scanMarginMm, right: scanMarginMm, bottom: scanMarginMm })
  .strict();
export type ScanMargins = z.infer<typeof scanMarginsSchema>;
export const FALLBACK_SCAN_RESOLUTIONS = [150, 300, 600];
export const FALLBACK_SCAN_COLOR_MODES = ['Color', 'Gray'];
export const scanChoiceSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !/[\x00-\x1f\x7f]/.test(v));
export const scanOptionsSchema = z.object({
  resolution: z.number().min(1).max(MAX_SCAN_RESOLUTION).default(300),
  color: scanChoiceSchema.default('Color'),
  source: scanChoiceSchema.optional(),
  batch: z.boolean().optional(),
  duplex: z.boolean().optional(),
});
const deviceSettingsSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  address: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine((v) => !/[\x00-\x1f\x7f]/.test(v), 'Invalid device address'),
  location: z.string().trim().max(80),
});
export const deviceInputSchema = z.object({
  ...deviceSettingsSchema.shape,
  kind: z.enum(['printer', 'scanner']),
  location: deviceSettingsSchema.shape.location.default(''),
});
export const deviceUpdateSchema = deviceSettingsSchema.extend({ previous: deviceSettingsSchema });
export type DeviceUpdate = z.infer<typeof deviceUpdateSchema>;
export type Mode = 'demo' | 'hardware';
export type PrintOptions = z.infer<typeof printOptionsSchema>;
export type ScanOptions = z.infer<typeof scanOptionsSchema>;
export type DeviceInput = z.infer<typeof deviceInputSchema>;
export type DeviceStatus = 'ready' | 'busy' | 'offline' | 'unknown';
export const JOB_STATUSES = [
  'queued',
  'processing',
  'awaiting-review',
  'completed',
  'canceled',
  'failed',
  'unknown',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const historyFiltersSchema = z.object({
  kind: z.enum(['print', 'scan']).optional(),
  filter: z.enum(['all', 'active', 'completed']).default('all'),
  search: z.string().trim().max(200).default(''),
  deviceId: z.uuid().optional(),
  status: z.enum(JOB_STATUSES).optional(),
  from: z.iso
    .datetime()
    .transform((value) => new Date(value).toISOString())
    .optional(),
  until: z.iso
    .datetime()
    .transform((value) => new Date(value).toISOString())
    .optional(),
});
export type HistoryFilters = z.input<typeof historyFiltersSchema>;
export interface HistoryDevice {
  id: string;
  name: string;
}
export const MAX_SCAN_TITLE_LENGTH = 120;
export const renameScanSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(MAX_SCAN_TITLE_LENGTH)
      .refine((value) => !/[\x00-\x1f\x7f]/.test(value)),
    previousTitle: z.string().max(1024),
  })
  .strict();
export interface Capabilities {
  // Legacy summary only; never infer selectable modes from this flag.
  color: boolean;
  // Undefined means unavailable; [] means no application-supported color modes.
  colorModes?: PrintOptions['color'][];
  // Undefined means unavailable; an empty array means no supported application sides.
  sides?: PrintOptions['sides'][];
  // Exact scaling modes advertised by the CUPS queue; legacy fitting is still available.
  printScaling?: PrintScaling[];
  media: PrintOptions['media'][];
}
export interface Device {
  id: string;
  name: string;
  kind: DeviceInput['kind'];
  address: string;
  location: string;
  provider: 'demo' | 'cups' | 'sane' | 'winspool' | 'wia';
  mode: Mode;
  status: DeviceStatus;
  target?: string;
  capabilities?: Capabilities;
  detail?: string;
}
// Integer pixels in the original, unrotated image, measured from its top-left corner.
// Crop before rotating; omitting crop restores the complete original image.
export interface ScanCrop {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface ScanPage {
  id: string;
  rotation: 0 | 90 | 180 | 270;
  crop?: ScanCrop;
}
export type ScanResolutions = number[] | { min: number; max: number; step?: number };
export interface ScanArea {
  widthMm: number;
  heightMm: number;
}
export function scanPixelCount(area: ScanArea, resolution: number): number {
  // Round up each axis so fractional device pixels never understate the budget.
  return (
    Math.ceil((area.widthMm * resolution) / 25.4) * Math.ceil((area.heightMm * resolution) / 25.4)
  );
}
export interface ScanCapabilities {
  // Current source area in mm, explicitly applied by the provider on acquisition.
  // Missing geometry is unknown, never assumed to be A4.
  acquisitionArea?: ScanArea;
  // True when the provider can also move the scan origin in mm (SANE -l/-t).
  // Missing means unsupported or unknown.
  adjustableOrigin?: boolean;
  // Undefined means unknown; [] means no selectable values within application limits.
  resolutions?: ScanResolutions;
  colorModes?: string[];
  defaultResolution?: number;
  defaultColorMode?: string;
}
// Duplex-only source names (for example "ADF Duplex") acquire both sides in one pass.
export function singleSidedFeeder(source?: string) {
  return (
    !!source &&
    /adf|document feeder/i.test(source) &&
    !/duplex|double.sided|both.sides|two.sided/i.test(source)
  );
}
export const duplexPairingSchema = z.strictObject({
  reverse: z.boolean(),
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
  acceptUnmatched: z.boolean(),
});
export type DuplexPairing = z.infer<typeof duplexPairingSchema>;

export function pairDuplexPages<T>(fronts: T[], backs: T[], reverse: boolean) {
  return Array.from({ length: Math.max(fronts.length, backs.length) }, (_, index) => ({
    front: fronts.at(index),
    back: index < backs.length ? backs.at(reverse ? backs.length - 1 - index : index) : undefined,
  }));
}
export interface ScanSources extends ScanCapabilities {
  sources: { name: string; feeder: boolean }[];
  duplex: boolean;
  warning?: string;
  // Edges skipped at acquisition for this source; absent when none are configured
  // or when the source cannot skip edges.
  margins?: ScanMargins;
}
// Edges can be skipped, and measured, only where both the area and its origin
// are adjustable. Otherwise saved edges are kept but not applied.
export function supportsScanMargins<T extends ScanCapabilities>(
  capabilities: T,
): capabilities is T & { acquisitionArea: ScanArea; adjustableOrigin: true } {
  return !!capabilities.acquisitionArea && capabilities.adjustableOrigin === true;
}
// The area left inside the skipped edges; undefined when they leave nothing to scan.
export function scanAreaWithin(area: ScanArea, margins?: ScanMargins): ScanArea | undefined {
  if (!margins) return area;
  const widthMm = area.widthMm - margins.left - margins.right;
  const heightMm = area.heightMm - margins.top - margins.bottom;
  return widthMm > 0 && heightMm > 0 ? { widthMm, heightMm } : undefined;
}
export function hasScanMargins(margins?: ScanMargins): margins is ScanMargins {
  return !!margins && Object.values(margins).some((mm) => mm > 0);
}
export function supportsScanResolution(resolutions: ScanResolutions, value: number): boolean {
  if (!Number.isFinite(value) || value < 1 || value > MAX_SCAN_RESOLUTION) return false;
  if (Array.isArray(resolutions)) return resolutions.includes(value);
  if (value < resolutions.min || value > resolutions.max) return false;
  if (!resolutions.step) return true;
  const steps = (value - resolutions.min) / resolutions.step;
  return Math.abs(steps - Math.round(steps)) < 0.00001;
}
export function scanSettingsError(
  capabilities: ScanCapabilities & { margins?: ScanMargins },
  options: ScanOptions,
) {
  if (
    !supportsScanResolution(
      capabilities.resolutions ?? FALLBACK_SCAN_RESOLUTIONS,
      options.resolution,
    )
  )
    return capabilities.resolutions === undefined
      ? 'Scanner resolutions are unknown. Choose a fallback resolution (150, 300 or 600 dpi), or retry discovery.'
      : 'The scanner does not support the selected resolution for this paper source.';
  if (capabilities.acquisitionArea) {
    const area = scanAreaWithin(capabilities.acquisitionArea, capabilities.margins);
    if (!area) return SCAN_MARGINS_ERROR;
    if (scanPixelCount(area, options.resolution) > MAX_SCAN_PIXELS) return SCAN_SIZE_ERROR;
  }
  if (!(capabilities.colorModes ?? FALLBACK_SCAN_COLOR_MODES).includes(options.color))
    return capabilities.colorModes === undefined
      ? 'Scanner color modes are unknown. Choose Color or Gray, or retry discovery.'
      : 'The scanner does not support the selected color mode for this paper source.';
}
export const blankPageSensitivities = ['low', 'standard', 'high'] as const;
export type BlankPageSensitivity = (typeof blankPageSensitivities)[number];
export type BlankPageCheck = { id: string; suggestedAt: BlankPageSensitivity | null };

export const scanPagesSchema = z.object({
  revision: z.string().min(1).max(80),
  pages: z
    .array(
      z.object({
        id: z.uuid(),
        rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
        crop: z
          .object({
            x: z.int().nonnegative(),
            y: z.int().nonnegative(),
            width: z.int().positive(),
            height: z.int().positive(),
          })
          .optional(),
      }),
    )
    .min(1)
    .max(MAX_SCAN_PAGES),
});
// Instance policy: whole days from job creation; edits/appends do not reset the clock.
export const retentionSchema = z
  .object({
    scanDays: z.int().min(1).max(3650),
    printDays: z.int().min(1).max(3650),
  })
  .strict();
export type RetentionPolicy = z.infer<typeof retentionSchema>;
export interface StorageVolume {
  paths: { path: string; kind: 'data' | 'current-scan' | 'previous-scan' }[];
  freeBytes: number | null;
  low: boolean;
}
export interface StorageUsage {
  measuredAt: string;
  stale: boolean;
  documentBytes: number;
  documentsPartial: boolean;
  volumesPartial: boolean;
  volumes: StorageVolume[];
}
export type StorageAvailability = 'available' | 'low' | 'unavailable';
export interface RetentionImpact {
  scans: number;
  prints: number;
}
export const DEFAULT_RETENTION: RetentionPolicy = { scanDays: 7, printDays: 7 };

export interface Job {
  id: string;
  deviceId: string;
  deviceName: string;
  kind: 'print' | 'scan';
  title: string;
  customTitle?: boolean;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  mode: Mode;
  options: PrintOptions | ScanOptions;
  error?: string;
  errorMessages?: import('./public-messages.js').PublicMessage[];
  hasFile: boolean;
  expiresAt?: string;
  pages?: ScanPage[];
  scanRevision?: string;
  recovery?: {
    revision: string;
    pageNumbers: number[];
    expiresAt: string;
    manualDuplex?: { frontCount: number; pageIds: string[]; scanningBacks: boolean };
  };
}
export type JobFilter = 'all' | 'active' | 'completed';
export interface JobPage {
  jobs: Job[];
  total: number;
  offset: number;
  nextCursor?: string;
}
export interface DiscoveryResult {
  devices: DeviceInput[];
  warnings: string[];
  hostDiscovery?: { source: 'macos-bonjour'; updatedAt: string };
}
export interface Snapshot {
  devices: Device[];
  devicesCheckedAt: string;
  jobs: Job[];
  mode: Mode;
  warnings: string[];
}
export interface OnboardingState {
  phase: 'welcome' | 'devices' | 'storage' | 'complete';
  mode: Mode;
  scanRoot: string;
  devices: Device[];
}
export interface SessionInfo {
  onboardingRequired: boolean;
  authenticationRequired: boolean;
  authenticated: boolean;
  user?: User;
  mode: Mode;
}

export interface User {
  id: string;
  username: string;
  createdAt: string;
}

export interface HardwareReport {
  checkedAt: string;
  platform: string;
  method: 'native' | 'container' | 'source';
  ready: boolean;
  checks: {
    id: string;
    label: string;
    state: 'ok' | 'empty' | 'missing' | 'unavailable' | 'permission' | 'timeout';
  }[];
  guidance: string;
  setupCommand?: string;
  note: string;
}

export {
  publicMessages,
  publicMessage,
  publicMessageText,
  publicErrorBody,
  publicMessageParts,
} from './public-messages.js';
export type { PublicMessageCode, MessageParams, PublicMessage } from './public-messages.js';
