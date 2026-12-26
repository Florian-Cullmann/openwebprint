// Real CUPS, IPP and SANE tools against virtual devices. Skipped unless
// OWP_VIRTUAL_PRINTER_URI names a disposable IPP destination; see docs/providers.md.
// This creates and removes a CUPS queue on localhost:631. It is not physical
// hardware validation.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { readConfig } from '../src/config.js';

const printerUri = process.env.OWP_VIRTUAL_PRINTER_URI;
async function until<T>(read: () => Promise<T> | T, ok: (value: T) => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await read();
    if (ok(value)) return value;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error('Timed out waiting for the virtual device');
}

describe.skipIf(!printerUri)('virtual CUPS and SANE', () => {
  let directory: string;
  let context: Awaited<ReturnType<typeof createApp>>;
  let queue: string | undefined;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'owp-virtual-'));
    context = await createApp(readConfig({ DATA_DIR: join(directory, 'data'), MODE: 'hardware' }), {
      background: false,
      staticDir: '/nonexistent',
    });
    await context.workspace.startHardware();
  }, 60_000);

  afterAll(async () => {
    await context?.app.close();
    if (queue) execFileSync('lpadmin', ['-h', 'localhost:631', '-x', queue]);
    await rm(directory, { recursive: true, force: true });
  });

  it('configures an IPP Everywhere queue, prints and follows the job', async () => {
    const service = context.workspace.hardware;
    const device = await service.addDevice({
      name: 'Virtual printer',
      kind: 'printer',
      address: printerUri!,
      location: '',
    });
    queue = device.target;
    expect(device.provider).toBe('cups');
    expect(device.capabilities?.media).toContain('iso_a4_210x297mm');
    expect(device.capabilities?.colorModes).toContain('monochrome');
    const pdf = await PDFDocument.create();
    pdf.addPage([595.28, 841.89]).drawText('openwebprint virtual printer');
    const job = await service.print(
      device.id,
      Buffer.from(await pdf.save()),
      'application/pdf',
      'virtual.pdf',
      { copies: 1, color: 'monochrome', sides: 'one-sided', media: 'iso_a4_210x297mm' },
    );
    expect(job.error).toBeUndefined();
    const done = await until(
      async () => (await service.tick(), service.job(job.id)),
      (value) => ['completed', 'failed', 'canceled'].includes(value.status),
    );
    expect(done.status).toBe('completed');
  }, 90_000);

  it('discovers the SANE test scanner and scans flatbed and feeder pages', async () => {
    const service = context.workspace.hardware;
    const found = await service.provider.discover();
    expect(found.devices.map((d) => d.address)).toContain('test:0');
    const device = await service.addDevice({
      name: 'Virtual scanner',
      kind: 'scanner',
      address: 'test:0',
      location: '',
    });
    expect(device.provider).toBe('sane');
    const sources = await service.scanSources(device.id);
    expect(sources.sources.map((s) => s.name)).toEqual(['Flatbed', 'Automatic Document Feeder']);
    const finished = async (id: string) =>
      until(
        () => service.job(id),
        (value) => value.status !== 'processing',
      );
    const flat = await finished(
      service.scan(device.id, { resolution: 75, color: 'Gray', source: 'Flatbed' }).id,
    );
    expect(flat.status).toBe('completed');
    expect(service.publicJob(flat).pages).toHaveLength(1);
    const batch = await finished(
      service.scan(device.id, {
        resolution: 75,
        color: 'Color',
        source: 'Automatic Document Feeder',
        batch: true,
      }).id,
    );
    expect(batch.status).toBe('completed');
    // The SANE test backend's simulated feeder holds ten sheets.
    expect(service.publicJob(batch).pages).toHaveLength(10);
  }, 120_000);
});
