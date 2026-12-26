import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  SCAN_MARGINS_ERROR,
  SCAN_SIZE_ERROR,
  scanAreaWithin,
  scanSettingsError,
  type Device,
  type Job,
  type ScanMargins,
  type ScanSources,
} from '@openwebprint/shared';
import { DemoProvider } from '../src/providers/demo.js';
import { HardwareProvider } from '../src/providers/hardware.js';
import { saneCapabilities } from '../src/providers/sane-capabilities.js';
import type { AcquisitionOptions } from '../src/providers/types.js';
import {
  CHECK_STRIP_MM,
  measureAndCheck,
  measureFrame,
  measuringColor,
  measuringResolution,
  retried,
  type MeasuringScan,
} from '../src/scan-margins.js';
import { publicJob, storedScanPages } from '../src/store.js';
import { fixture } from './helpers.js';

// Synthetic images and stubbed providers only; no physical scanner is used.
const area = { widthMm: 215.9, heightMm: 296.926 };
const none: ScanMargins = { top: 0, left: 0, right: 0, bottom: 0 };
function page(paint: (x: number, y: number) => number | undefined = () => undefined) {
  const width = 2550; // 215.9 mm at 300 dpi
  const height = 3507; // 296.926 mm at 300 dpi
  const pixels = new Uint8Array(width * height).fill(250);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < 60; x++) {
      const left = paint(x, y);
      if (left !== undefined) pixels[y * width + x] = left;
    }
  for (let y = 0; y < 60; y++)
    for (let x = 0; x < width; x++) {
      const top = paint(x, y);
      if (top !== undefined) pixels[y * width + x] = top;
    }
  return { pixels, width, height };
}
const measure = ({ pixels, width, height }: ReturnType<typeof page>) =>
  measureFrame(pixels, width, height, area);

describe('measuring the scanner frame (synthetic images)', () => {
  it('finds a dark left strip and a top wedge that fades out, and nothing on a clean page', () => {
    expect(measure(page())).toEqual(none);
    // Left: 14 dark columns, then a soft ramp; the ramp's 100 and 190 columns
    // are still darker than 80% of the paper (200), so the strip is 16 px.
    // Top: a wedge 12 px deep at the left, thinning to nothing at 90% width.
    const framed = page((x, y) => {
      if (x < 14) return 30;
      if (x === 14) return 100;
      if (x === 15) return 190;
      if (x === 16) return 230;
      return y < Math.round(12 * (1 - x / 2295)) ? 20 : undefined;
    });
    // 16 px / 11.81 px/mm + 0.3 mm = 1.65 -> 1.7; 12 px / 11.81 + 0.3 = 1.32 -> 1.4.
    expect(measure(framed)).toEqual({ top: 1.4, left: 1.7, right: 0, bottom: 0 });
  });
  it('ignores dust on an edge', () => {
    expect(measure(page((x, y) => (x >= 900 && x < 905 && y < 8 ? 0 : undefined)))).toEqual(none);
  });
  it('rejects an open lid or a dark sheet, and a document covering an edge', () => {
    const dark = page();
    dark.pixels.fill(40);
    expect(() => measure(dark)).toThrow('The measuring scan is too dark.');
    const band = page((_x, y) => (y < 59 ? 15 : undefined)); // 5 mm, then grow it past 8 mm
    expect(measure(band).top).toBe(5.3);
    const deep = page();
    deep.pixels.fill(10, 0, deep.width * 120);
    expect(() => measure(deep)).toThrow('Something dark covers an edge');
  });
  it('measures at 300 dpi in gray when the scanner offers it, otherwise the closest setting', () => {
    expect(measuringResolution({ resolutions: [100, 200, 300, 600] })).toBe(300);
    expect(measuringResolution({ resolutions: [150, 400] })).toBe(400);
    expect(measuringResolution({ resolutions: { min: 100, max: 450, step: 100 } })).toBe(300);
    expect(measuringResolution({ resolutions: { min: 400, max: 1200 } })).toBe(400);
    expect(measuringResolution({})).toBe(300);
    expect(measuringColor({ colorModes: ['Lineart', 'Gray', 'Color'] })).toBe('Gray');
    expect(measuringColor({ colorModes: ['Lineart', 'Color'] })).toBe('Color');
    expect(measuringColor({ colorModes: ['Color', 'Grayscale'] })).toBe('Grayscale');
  });
});

describe('checking measured edges with test strips (simulated scanner)', () => {
  // A frame 0.85 mm deep at the top and 1.7 mm at the left (or wider at the
  // bottom), measured as measureFrame does: what remains visible plus 0.3 mm,
  // rounded up to 0.1 mm.
  const reading = (remaining: number) =>
    remaining > 1e-9 ? Math.ceil(Math.round((remaining + 0.3) * 1000) / 100) / 10 : 0;
  function scanner(top: (requested: number) => number, bottomLeft = 1.7) {
    return vi.fn<MeasuringScan>(async ({ margins = none, strip }) => ({
      top: reading(0.85 - top(margins.top)),
      left: reading((strip?.at === 'bottom' ? bottomLeft : 1.7) - margins.left),
      right: 0,
      bottom: 0,
    }));
  }
  it('raises an edge the scanner does not move until test strips show no frame', async () => {
    // Like a Brother DCP-L1652W: top offsets start about 3 mm short, and not
    // below 0, and the left frame widens to 2.1 mm in its last few millimetres.
    const scan = scanner((requested) => Math.max(0, requested - 3.03), 2.1);
    const result = await measureAndCheck(area, true, scan);
    // Top: 1.2 -> 2.4 -> 3.6 (0.57 mm moved, 0.6 mm left) -> 4.2, which moves
    // 1.17 mm. Left: 2.0, then 0.1 mm + 0.3 mm more where the bottom strip shows it.
    expect(result).toEqual({
      margins: { top: 4.2, left: 2.4, right: 0, bottom: 0 },
      checked: true,
      raised: true,
    });
    expect(scan).toHaveBeenCalledTimes(1 + 4 * 2);
    expect(scan.mock.calls[0]).toEqual([{}, area]);
    const first = { top: 1.2, left: 2, right: 0, bottom: 0 };
    const stripArea = { widthMm: 215.9 - 2, heightMm: CHECK_STRIP_MM };
    expect(scan.mock.calls.slice(1, 3)).toEqual([
      [{ margins: first, strip: { at: 'top', heightMm: 15 } }, stripArea],
      [{ margins: first, strip: { at: 'bottom', heightMm: 15 } }, stripArea],
    ]);
  });
  it('keeps measured edges a test strip confirms, and checks no edges or feeders', async () => {
    const exact = scanner((requested) => requested);
    expect(await measureAndCheck(area, true, exact)).toEqual({
      margins: { top: 1.2, left: 2, right: 0, bottom: 0 },
      checked: true,
      raised: false,
    });
    expect(exact).toHaveBeenCalledTimes(3);
    const feeder = scanner(() => 0);
    expect(await measureAndCheck(area, false, feeder)).toMatchObject({ checked: false });
    expect(feeder).toHaveBeenCalledTimes(1);
    const clean = vi.fn<MeasuringScan>(async () => none);
    expect(await measureAndCheck(area, true, clean)).toEqual({
      margins: none,
      checked: false,
      raised: false,
    });
    expect(clean).toHaveBeenCalledTimes(1);
  });
  it('tries a measuring scan again after a pause before giving up', async () => {
    let calls = 0;
    const flaky = () =>
      ++calls < 3 ? Promise.reject(new Error('Invalid argument')) : Promise.resolve(calls);
    expect(await retried(flaky, [0, 0])).toBe(3);
    calls = -10;
    await expect(retried(flaky, [0, 0])).rejects.toThrow('Invalid argument');
    expect(calls).toBe(-7);
  });
  it('checks the bottom with a strip at the bottom, and gives up where edges do not move', async () => {
    const bottom = vi.fn<MeasuringScan>(async ({ strip }) => ({
      ...none,
      bottom: strip ? 0 : 1.1,
    }));
    expect((await measureAndCheck(area, true, bottom)).margins).toEqual({ ...none, bottom: 1.1 });
    expect(bottom.mock.calls.map(([options]) => options.strip?.at)).toEqual([
      undefined,
      'top',
      'bottom',
    ]);
    const ignored = scanner(() => 0);
    await expect(measureAndCheck(area, true, ignored)).rejects.toMatchObject({
      statusCode: 422,
      message: expect.stringContaining('does not move its scan area'),
    });
  });
});

it('counts only the area inside the skipped edges against the pixel budget', () => {
  const capabilities = { resolutions: [1200], colorModes: ['Gray'], acquisitionArea: area };
  const options = { resolution: 1200, color: 'Gray' };
  expect(scanAreaWithin(area, { top: 1.4, left: 1.7, right: 0, bottom: 0 })).toEqual({
    widthMm: 215.9 - 1.7,
    heightMm: 296.926 - 1.4,
  });
  expect(scanSettingsError(capabilities, options)).toBe(SCAN_SIZE_ERROR);
  expect(
    scanSettingsError({ ...capabilities, acquisitionArea: { widthMm: 60, heightMm: 70 } }, options),
  ).toBeUndefined();
  expect(
    scanSettingsError(
      {
        ...capabilities,
        acquisitionArea: { widthMm: 15, heightMm: 70 },
        margins: { ...none, left: 8, right: 8 },
      },
      options,
    ),
  ).toBe(SCAN_MARGINS_ERROR);
});

describe('SANE geometry (stubbed command)', () => {
  const scanner: Device = {
    id: randomUUID(),
    name: 'Geometry fixture',
    kind: 'scanner',
    mode: 'hardware',
    address: 'airscan:e0:Fixture',
    target: 'airscan:e0:Fixture',
    provider: 'sane',
    status: 'unknown',
    location: '',
  };
  const settings = '    --resolution 300|600dpi [300]\n    --mode Color|Gray [Color]\n';
  const origin = '    -l 0..210.5mm [0]\n    -t 0..291.526mm [0]\n';
  const extent = '    -x 5.4..215.9mm [215.9]\n    -y 5.4..296.926mm [296.926]\n';
  const options = settings + origin + extent;
  function stub(output = options) {
    return vi.fn(async (_tool: string, args: string[]) =>
      args.includes('--all-options') ? output : '',
    );
  }
  const geometry = (run: ReturnType<typeof stub>) =>
    (run.mock.calls.find(([, args]) => !args.includes('--all-options'))![1] as string[]).slice(-8);
  it('starts inside the skipped edges and shrinks the extent, and changes nothing without them', async () => {
    let run = stub();
    await new HardwareProvider('localhost:631', run).scan(scanner, '/safe/page.png', {
      resolution: 300,
      color: 'Gray',
      margins: { top: 1.4, left: 1.7, right: 0, bottom: 0 },
    });
    expect(geometry(run)).toEqual(['-l', '1.7', '-t', '1.4', '-x', '214.2', '-y', '295.526']);
    run = stub();
    await new HardwareProvider('localhost:631', run).scan(scanner, '/safe/page.png', {
      resolution: 300,
      color: 'Gray',
      margins: none,
    });
    expect(geometry(run).slice(-4)).toEqual(['-x', '215.9', '-y', '296.926']);
    expect(geometry(run)).not.toContain('-l');
  });
  it('scans a measuring strip at the top or bottom of the area inside the edges', async () => {
    const margins = { top: 1.4, left: 1.7, right: 0, bottom: 2 };
    for (const [at, top] of [
      ['top', '1.4'],
      ['bottom', '279.926'], // 296.926 - 2 - 15
    ] as const) {
      const run = stub();
      await new HardwareProvider('localhost:631', run).scan(scanner, '/safe/page.png', {
        resolution: 300,
        color: 'Gray',
        margins,
        strip: { at, heightMm: 15 },
      });
      expect(geometry(run)).toEqual(['-l', '1.7', '-t', top, '-x', '214.2', '-y', '15']);
    }
  });
  it('applies edges only where the source reports an adjustable area and origin', async () => {
    expect(saneCapabilities(options)).toMatchObject({
      acquisitionArea: area,
      adjustableOrigin: true,
    });
    const cases: [string, string[]][] = [
      [settings + extent, ['-x', '215.9', '-y', '296.926']], // no -l/-t
      [
        settings + '    -l 0..210.5mm [inactive]\n    -t 0..291.526mm [0]\n' + extent,
        ['-x', '215.9', '-y', '296.926'],
      ],
      [
        settings + '    -l 0..2480pel [0]\n    -t 0..3508pel [0]\n' + extent,
        ['-x', '215.9', '-y', '296.926'],
      ],
      [settings + origin, []], // area unknown: no geometry at all, as without edges
    ];
    for (const [output, expected] of cases) {
      expect(saneCapabilities(output).adjustableOrigin, output).toBeUndefined();
      const run = stub(output);
      await new HardwareProvider('localhost:631', run).scan(scanner, '/safe/page.png', {
        resolution: 300,
        color: 'Gray',
        margins: { ...none, top: 2, left: 1 },
      });
      const args = run.mock.calls.find(([, args]) => !args.includes('--all-options'))![1];
      expect(args, output).not.toContain('-l');
      expect(args, output).not.toContain('-t');
      expect(args.slice(args.indexOf('Gray') + 1), output).toEqual(expected);
    }
  });
});

describe('saved edges per scanner and paper source (demo provider)', () => {
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  afterEach(async () => {
    await f?.close();
    f = undefined;
  });
  const scanner = () => f!.store.devices('demo').find((d) => d.kind === 'scanner')!;
  const sources = (query = '') =>
    f!.app.inject({
      url: `/api/devices/${scanner().id}/scan-sources${query}`,
      headers: f!.headers,
    });
  const save = (payload: Record<string, unknown>) =>
    f!.app.inject({
      method: 'PUT',
      url: `/api/devices/${scanner().id}/scan-margins`,
      headers: f!.headers,
      payload,
    });
  const measure = (payload: Record<string, unknown>) =>
    f!.app.inject({
      method: 'POST',
      url: `/api/devices/${scanner().id}/scan-margins/measure`,
      headers: f!.headers,
      payload,
    });
  const edges = { top: 1.5, left: 2, right: 0, bottom: 0 };

  it('saves edges for one source only, applies them to its scans, and clears them', async () => {
    const provider = new DemoProvider();
    const scan = vi.spyOn(provider, 'scan');
    f = await fixture({ provider });
    expect((await sources('?source=Flatbed')).json<ScanSources>().margins).toBeUndefined();
    const saved = await save({ source: 'Flatbed', margins: edges });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json<ScanSources>().margins).toEqual(edges);
    expect((await sources('?source=Flatbed')).json<ScanSources>().margins).toEqual(edges);
    expect((await sources()).json<ScanSources>().margins).toBeUndefined();
    expect((await sources('?source=ADF')).json<ScanSources>().margins).toBeUndefined();

    // A request cannot choose its own edges; the saved ones are applied.
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/scans',
      headers: f.headers,
      payload: {
        deviceId: scanner().id,
        options: { resolution: 300, color: 'Color', source: 'Flatbed', margins: none },
      },
    });
    expect(response.statusCode, response.body).toBe(202);
    await f.service.close();
    expect((scan.mock.calls.at(-1)![2] as AcquisitionOptions).margins).toEqual(edges);
    const job = publicJob(f.service.job(response.json<Job>().id));
    const [stored] = storedScanPages(f.service.job(job.id));
    // 2480 x 3508 at 300 dpi, minus 24 px (2 mm) left and 18 px (1.5 mm) top.
    expect(await sharp(stored.path).metadata()).toMatchObject({ width: 2456, height: 3490 });
    expect(job.options).not.toHaveProperty('margins');

    expect((await save({ source: 'Flatbed', margins: none })).json<ScanSources>().margins).toBe(
      undefined,
    );
    expect(f.store.setting(`scan-margins:demo:${scanner().id}`)).toBeUndefined();
  });

  it('validates edges and forgets them with the scanner', async () => {
    f = await fixture();
    expect((await save({ margins: { ...edges, left: 10.5 } })).statusCode).toBe(400);
    expect((await save({ margins: { top: 1 } })).statusCode).toBe(400);
    expect((await save({ margins: edges, extra: true })).statusCode).toBe(400);
    expect((await save({ margins: edges })).statusCode).toBe(200);
    const id = scanner().id;
    expect(f.store.setting(`scan-margins:demo:${id}`)).toBeDefined();
    const removed = await f.app.inject({
      method: 'DELETE',
      url: `/api/devices/${id}`,
      headers: f.headers,
    });
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    expect(f.store.setting(`scan-margins:demo:${id}`)).toBeUndefined();
  });

  it('keeps edges after a rename, resets them after a destination change and rejects the old address', async () => {
    const provider = new DemoProvider();
    const scan = vi.spyOn(provider, 'scan');
    f = await fixture({ provider });
    const { id, address, name, location } = scanner();
    expect((await save({ deviceAddress: address, margins: edges })).statusCode).toBe(200);
    await f.service.updateDevice(id, {
      name: 'Renamed scanner',
      location,
      address,
      previous: { name, location, address },
    });
    expect((await sources()).json<ScanSources>().margins).toEqual(edges);

    await f.service.updateDevice(id, {
      name: 'Renamed scanner',
      location,
      address: 'demo://new-scanner',
      previous: { name: 'Renamed scanner', location, address },
    });
    expect((await sources()).json<ScanSources>().margins).toBeUndefined();
    expect((await save({ deviceAddress: address, margins: edges })).json().code).toBe(
      'device_address_changed',
    );
    expect((await measure({ deviceAddress: address })).json().code).toBe('device_address_changed');
    expect(scan).not.toHaveBeenCalled();
  });

  it('simulates a measuring strip inside the edges', async () => {
    f = await fixture();
    const folder = await mkdtemp(join(tmpdir(), 'owp-strip-'));
    try {
      const path = join(folder, 'strip.png');
      await new DemoProvider().scan(scanner(), path, {
        resolution: 300,
        color: 'Gray',
        margins: edges,
        strip: { at: 'bottom', heightMm: 15 },
      });
      // 2480 px minus 24 px (2 mm) wide, 15 mm (177 px) high.
      expect(await sharp(path).metadata()).toMatchObject({ width: 2456, height: 177 });
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it('measures with a full-area gray scan, ignoring saved edges, without saving the result', async () => {
    const provider = new DemoProvider();
    const scan = vi.spyOn(provider, 'scan');
    f = await fixture({ provider });
    await save({ source: 'Flatbed', margins: edges });
    const measured = await measure({ source: 'Flatbed' });
    expect(measured.statusCode, measured.body).toBe(200);
    // The demo page has no frame: white paper all the way to its edges.
    expect(measured.json()).toEqual({ margins: none, checked: false, raised: false });
    expect(scan.mock.calls.at(-1)![2]).toEqual({
      resolution: 300,
      color: 'Gray',
      source: 'Flatbed',
    });
    expect((await sources('?source=Flatbed')).json<ScanSources>().margins).toEqual(edges);
  });

  it('neither saves, measures nor applies edges where the source cannot move its origin', async () => {
    class FixedOrigin extends DemoProvider {
      async scanSources() {
        return { ...(await super.scanSources()), adjustableOrigin: false };
      }
    }
    const provider = new FixedOrigin();
    const scan = vi.spyOn(provider, 'scan');
    f = await fixture({ provider });
    const refused = await save({ source: 'Flatbed', margins: edges });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe('scan_margins_unsupported');
    const measured = await measure({ source: 'Flatbed' });
    expect(measured.statusCode).toBe(409);
    expect(scan).not.toHaveBeenCalled();
    expect((await save({ source: 'Flatbed', margins: none })).statusCode).toBe(200);

    // Edges saved while the source could skip them are kept, but neither
    // reported nor applied: the scan uses the whole area, as without them.
    f.store.set(
      `scan-margins:demo:${scanner().id}`,
      JSON.stringify({ version: 1, entries: { '"Flatbed"': edges } }),
    );
    expect((await sources('?source=Flatbed')).json<ScanSources>().margins).toBeUndefined();
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/scans',
      headers: f.headers,
      payload: {
        deviceId: scanner().id,
        options: { resolution: 300, color: 'Color', source: 'Flatbed' },
      },
    });
    expect(response.statusCode, response.body).toBe(202);
    await f.service.close();
    const [stored] = storedScanPages(f.service.job(response.json<Job>().id));
    expect(await sharp(stored.path).metadata()).toMatchObject({ width: 2480, height: 3508 });
  });
});
