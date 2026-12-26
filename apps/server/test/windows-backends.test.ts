// Stubbed PowerShell: these tests run no Windows API and touch no hardware.
import { describe, expect, it, vi } from 'vitest';
import type { PowerShell } from '../src/providers/windows/powershell.js';
import { readResult } from '../src/providers/windows/powershell.js';
import { WindowsPrinterBackend } from '../src/providers/windows/print.js';
import { WiaScannerBackend } from '../src/providers/windows/scan.js';

const canon = 'Canon MG4200 series Printer';
const input = (kind: 'printer' | 'scanner', address: string) => ({
  name: 'Canon',
  kind,
  address,
  location: '',
});

describe('Windows backends', () => {
  it('discovers a queue, maps only reported capabilities and passes values as environment', async () => {
    const run = vi.fn<PowerShell>().mockResolvedValue({ printers: [canon] });
    const backend = new WindowsPrinterBackend(run);
    const [found] = (await backend.discover()).devices;
    run.mockResolvedValue({
      status: 'Normal',
      color: ['Color', 'Grayscale'],
      duplex: ['OneSided', 'TwoSidedLongEdge'],
      media: ['ISOA4', 'ISOB5'],
    });
    const device = await backend.add(found, 'id');
    expect(device).toMatchObject({ target: canon, provider: 'winspool', status: 'ready' });
    expect(device.capabilities).toEqual({
      color: true,
      colorModes: ['color', 'monochrome'],
      sides: ['one-sided', 'two-sided-long-edge'],
      media: ['iso_a4_210x297mm'],
    });
    run.mockResolvedValue({ ok: true });
    await backend.print(device, 'C:\\job.pdf', 'a"; calc', {
      copies: 2,
      color: 'monochrome',
      sides: 'two-sided-long-edge',
      media: 'iso_a4_210x297mm',
    });
    const [script, env] = run.mock.lastCall!;
    expect(script).not.toContain('calc');
    expect(env).toMatchObject({ OWP_PRINTER: canon, OWP_DUPLEX: 'Vertical', OWP_PAPER: 'A4' });
  });

  it('never infers completion when a job leaves the queue', async () => {
    const run = vi.fn<PowerShell>().mockResolvedValue({ status: null });
    const job = { externalId: 'owp-1' } as never;
    const device = { target: canon } as never;
    expect(await new WindowsPrinterBackend(run).poll(job, device)).toMatchObject({
      status: 'unknown',
    });
  });

  it('offers only what WIA reports and scans the flatbed', async () => {
    const run = vi.fn<PowerShell>().mockResolvedValue({
      resolutions: [75, 300],
      dataTypes: [2, 3],
      bed: { width: 8500, height: 11690 },
    });
    const backend = new WiaScannerBackend(run);
    const device = await backend.add(input('scanner', 'wia://%7Bid%7D%5C0000'), 'id');
    expect(device.target).toBe('{id}\\0000');
    expect(await backend.scanSources(device)).toMatchObject({
      sources: [],
      resolutions: [75, 300],
      colorModes: ['Color', 'Gray'],
      acquisitionArea: { widthMm: 215.9, heightMm: 296.9 },
    });
    await backend.scan(device, 'C:\\page-1.png', { resolution: 300, color: 'Gray' });
    expect(run.mock.lastCall![1]).toMatchObject({ OWP_DPI: '300', OWP_INTENT: '2' });
    await expect(
      backend.scan(device, 'C:\\page-1.png', { resolution: 600, color: 'Gray' }),
    ).rejects.toThrow('resolution');
    await expect(
      backend.scan(device, 'p.png', { resolution: 300, color: 'Gray', batch: true }),
    ).rejects.toThrow('flatbed');
  });

  it('returns curated errors', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => readResult('{"error":"failed","detail":"secret path"}')).toThrow(
      /^Windows could not complete/,
    );
    warn.mockRestore();
  });
});
