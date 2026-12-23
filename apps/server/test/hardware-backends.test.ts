// Routing and platform-selection tests with fake backends; no hardware is involved.
import { describe, expect, it, vi } from 'vitest';
import { publicErrorBody, type Device, type DeviceInput } from '@openwebprint/shared';
import { HardwareProvider } from '../src/providers/hardware.js';
import { HardwareOrchestrator } from '../src/providers/orchestrator.js';
import { createHardwareProvider } from '../src/providers/platform.js';
import type { PrinterBackend, ScannerBackend } from '../src/providers/types.js';
import type { StoredJob } from '../src/store.js';

const saved = (kind: Device['kind'], provider: Device['provider']): Device => ({
  id: 'id',
  name: 'Saved',
  kind,
  provider,
  address: kind === 'printer' ? 'cups://Saved' : 'airscan:e0:Saved',
  target: 'Saved',
  location: '',
  mode: 'hardware',
  status: 'ready',
  capabilities: { color: true, media: ['iso_a4_210x297mm'] },
});
const input = (kind: Device['kind'], address: string): DeviceInput => ({
  name: 'New',
  kind,
  address,
  location: '',
});
function fakeScanner(id: 'sane' | 'cups', prefix: string, address: string) {
  return {
    id,
    accepts: (value: string) => value.startsWith(prefix),
    discover: vi.fn(async () => ({
      devices: [input('scanner', address)],
      warnings: [] as string[],
    })),
    add: vi.fn(async () => saved('scanner', id)),
    inspect: vi.fn(async (device: Device) => device),
    scanSources: vi.fn(async () => ({ sources: [], duplex: false })),
    scan: vi.fn(async () => {}),
  } satisfies ScannerBackend;
}
const config = { cupsServer: 'localhost:631', hostDiscoveryFile: undefined };

describe('hardware backend registry', () => {
  it('routes new addresses by acceptance and saved devices by persisted id', async () => {
    // The second id is a stand-in: only two real ids exist today.
    const first = fakeScanner('sane', 'a:', 'a:1');
    const second = fakeScanner('cups', 'b:', 'b:1');
    const provider = new HardwareOrchestrator({ printers: [], scanners: [first, second] });
    await provider.add(input('scanner', 'b:1'), 'id');
    expect(second.add).toHaveBeenCalledOnce();
    await provider.add(input('scanner', 'unrecognized'), 'id');
    expect(first.add).toHaveBeenCalledOnce();
    await provider.scan(saved('scanner', 'cups'), '/out.png', { resolution: 300, color: 'Gray' });
    expect(second.scan).toHaveBeenCalledOnce();
    expect(first.scan).not.toHaveBeenCalled();
    expect((await provider.discover()).devices.map((d) => d.address).sort()).toEqual([
      'a:1',
      'b:1',
    ]);
  });

  it('never falls back to another engine for a saved device', async () => {
    const other = fakeScanner('sane', 'a:', 'a:1');
    const printer: PrinterBackend = {
      id: 'cups',
      accepts: () => true,
      discover: async () => ({ devices: [], warnings: [] }),
      add: vi.fn(),
      inspect: vi.fn(),
      print: vi.fn(),
      poll: vi.fn(),
      cancel: vi.fn(),
    };
    const provider = new HardwareOrchestrator({ printers: [printer], scanners: [other] });
    const orphan = saved('scanner', 'cups');
    expect(await provider.inspect(orphan)).toMatchObject({
      status: 'unknown',
      capabilities: undefined,
    });
    await expect(provider.scanSources(orphan)).rejects.toThrow('not available on this system');
    await expect(
      provider.scan(orphan, '/out.png', { resolution: 300, color: 'Gray' }),
    ).rejects.toThrow('not available on this system');
    expect(other.scan).not.toHaveBeenCalled();
    expect(printer.print).not.toHaveBeenCalled();
  });
});

describe('platform selection', () => {
  it.each(['linux', 'darwin', 'freebsd'] as const)('keeps CUPS and SANE on %s', (platform) => {
    expect(createHardwareProvider(config, platform)).toBeInstanceOf(HardwareProvider);
  });

  it('reports Windows as unsupported without simulating or probing anything', async () => {
    const provider = createHardwareProvider(config, 'win32');
    const found = await provider.discover();
    expect(found.devices).toEqual([]);
    expect(publicErrorBody(found.warnings[0]).code).toBe('hardware_unsupported_system');
    await expect(provider.add(input('printer', 'cups://Office'), 'id')).rejects.toMatchObject({
      statusCode: 501,
    });
    const moved = await provider.inspect(saved('printer', 'cups'));
    expect(moved.status).toBe('unknown');
    expect(moved.capabilities).toBeUndefined();
    expect(publicErrorBody(moved.detail!).code).toBe('hardware_backend_unavailable');
    await expect(provider.cancel({} as StoredJob, saved('printer', 'cups'))).rejects.toMatchObject({
      statusCode: 501,
    });
  });
});
