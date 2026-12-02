import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import type { Device, DeviceUpdate } from '@openwebprint/shared';
import { DemoProvider } from '../src/providers/demo.js';
import { HardwareProvider } from '../src/providers/hardware.js';
import { AppError } from '../src/errors.js';
import { fixture, pdf } from './helpers.js';

let f: Awaited<ReturnType<typeof fixture>> | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});
function edit(device: Device, changes: Partial<DeviceUpdate>) {
  const { name, location, address } = device;
  return { name, location, address, previous: { name, location, address }, ...changes };
}
const scanOptions = { resolution: 150, color: 'Gray' };
const printOptions = {
  color: 'monochrome',
  copies: 1,
  sides: 'one-sided',
  media: 'iso_a4_210x297mm',
} as const;
const printerAttributes = {
  'printer-state': 'idle',
  'print-color-mode-supported': ['monochrome'],
  'sides-supported': ['one-sided'],
  'media-supported': ['iso_a4_210x297mm'],
};

it('preserves the original scanner, PDF and job name across an address change, restart and append', async () => {
  const provider = new DemoProvider();
  const read = vi.spyOn(provider, 'scanSources');
  f = await fixture({ provider });
  const scanner = f.store.devices('demo').find((d) => d.kind === 'scanner')!;
  const job = f.service.scan(scanner.id, scanOptions);
  await vi.waitFor(() => expect(f!.service.job(job.id).status).toBe('completed'), {
    timeout: 10000,
  });
  const original = await f.service.document(job.id);
  const oldJob = f.service.job(job.id);
  read.mockClear();
  const settings = edit(scanner, {
    address: 'demo://new-scanner',
    name: 'Archive',
    location: 'Lab',
  });
  const saved = await f.app.inject({
    method: 'PUT',
    url: `/api/devices/${scanner.id}`,
    headers: f.headers,
    payload: settings,
  });
  expect(saved.statusCode).toBe(200);
  expect(saved.json()).toMatchObject({
    id: scanner.id,
    kind: 'scanner',
    address: settings.address,
  });
  expect(read.mock.calls.length).toBeGreaterThan(0);
  expect(f.service.job(job.id)).toEqual(oldJob);
  expect(await f.service.document(job.id)).toEqual(original);
  const directory = f.dataDir;
  await f.close(false);
  f = undefined;
  f = await fixture({ dataDir: directory, provider });
  expect(f.service.device(scanner.id)).toMatchObject({
    name: 'Archive',
    location: 'Lab',
    address: settings.address,
  });
  read.mockClear();
  await f.service.scanSources(scanner.id, 'ADF');
  expect(read).not.toHaveBeenCalled();
  f.service.scan(scanner.id, scanOptions, job.id);
  await vi.waitFor(() => expect(f!.service.job(job.id).scanPages).toHaveLength(2), {
    timeout: 10000,
  });
  expect(f.service.job(job.id).deviceName).toBe(scanner.name);
});

it('validates input, access, mode and stale edits, and changes labels without probing', async () => {
  const provider = new DemoProvider();
  const add = vi.spyOn(provider, 'add');
  f = await fixture({ provider });
  const [device, other] = f.store.devices('demo');
  const put = (payload: object, headers: Record<string, string> = f!.headers, id = device.id) =>
    f!.app.inject({ method: 'PUT', url: `/api/devices/${id}`, headers, payload });
  const update = edit(device, { name: 'Office' });
  add.mockClear();
  expect((await put(update, { 'x-openwebprint': '1' })).statusCode).toBe(401);
  expect((await put(update, { ...f.headers, origin: 'https://other.invalid' })).statusCode).toBe(
    403,
  );
  expect((await put({ ...update, kind: 'scanner' })).statusCode).toBe(400);
  expect((await put({ ...update, name: '  ' })).statusCode).toBe(400);
  expect(
    (await put({ name: update.name, address: update.address, previous: update.previous }))
      .statusCode,
  ).toBe(400);
  expect((await put({ ...update, location: 'x'.repeat(81) })).statusCode).toBe(400);
  expect((await put(edit(device, { address: other.address }))).statusCode).toBe(409);
  expect((await put(edit(device, { address: 'cups://Office' }))).statusCode).toBe(400);
  const hidden = { ...device, id: randomUUID(), mode: 'hardware' as const };
  f.store.putDevice(hidden);
  expect((await put(update, f.headers, hidden.id)).statusCode).toBe(404);
  expect((await put(update)).json()).toMatchObject({ id: device.id, name: 'Office' });
  expect((await put(edit(device, { address: 'demo://stale' }))).json().code).toBe(
    'device_settings_changed',
  );
  expect(add).not.toHaveBeenCalled();
  expect(
    (await f.service.snapshot()).devices.find((d) => d.id === device.id)?.capabilities,
  ).toEqual(device.capabilities);
});

it('keeps existing CUPS queues intact and rolls back a failed replacement probe (stubbed CUPS)', async () => {
  const run = vi.fn(async (_tool: string, _args: string[]) => '');
  const request = vi.fn().mockResolvedValue(printerAttributes);
  const provider = new HardwareProvider('localhost:631', run, request);
  f = await fixture({ provider, mode: 'hardware' });
  const first = await f.service.addDevice({
    kind: 'printer',
    name: 'Printer',
    location: '',
    address: 'ipp://old.local/ipp/print',
  });
  const second = await f.service.addDevice({
    kind: 'printer',
    name: 'Other',
    location: '',
    address: 'cups://Office',
  });
  const change = (address: string) => f!.service.updateDevice(first.id, edit(first, { address }));
  run.mockClear();
  await expect(change('cups://OFFICE')).rejects.toThrow('already configured');
  await expect(
    f.service.updateDevice(second.id, edit(second, { address: `cups://${first.target}` })),
  ).rejects.toThrow('already configured');
  await expect(
    f.service.updateDevice(second.id, edit(second, { address: 'ipp://OLD.local:631/ipp/print' })),
  ).rejects.toThrow('already configured');
  await expect(change('file:///invalid')).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  request.mockRejectedValueOnce(new Error('unavailable'));
  await expect(change('ipp://new.local/ipp/print')).rejects.toThrow('print options');
  const queue = run.mock.calls[0][1][3];
  expect(queue).toMatch(/^owp_[a-f0-9]{32}$/);
  expect(queue).not.toBe(first.target);
  expect(run.mock.calls[1]).toEqual(['lpadmin', ['-h', 'localhost:631', '-x', queue]]);
  expect(f.service.device(first.id)).toEqual(first);
  run.mockClear();
  request.mockResolvedValueOnce({ ...printerAttributes, 'sides-supported': undefined });
  await expect(change('cups://NoSides')).rejects.toThrow('must support a color mode');
  expect(run.mock.calls).toEqual([['lpstat', ['-h', 'localhost:631', '-p', 'NoSides']]]);
  expect(f.service.device(first.id)).toEqual(first);
  run.mockClear();
  request.mockResolvedValueOnce({ ...printerAttributes, 'media-supported': ['unsupported'] });
  await expect(change('ipp://new.local/ipp/print')).rejects.toThrow('must support a color mode');
  expect(run.mock.calls[1]).toEqual([
    'lpadmin',
    ['-h', 'localhost:631', '-x', run.mock.calls[0][1][3]],
  ]);
  expect(f.service.device(first.id)).toEqual(first);
  run.mockClear();
  request.mockResolvedValueOnce({
    ...printerAttributes,
    'print-color-mode-supported': ['color'],
  });
  const updated = await change('cups://Replacement');
  expect(run.mock.calls).toEqual([['lpstat', ['-h', 'localhost:631', '-p', 'Replacement']]]);
  expect(updated).toMatchObject({
    id: first.id,
    target: 'Replacement',
    capabilities: { colorModes: ['color'] },
  });
  expect(f.service.device(second.id)).toEqual(second);
  run.mockClear();
  const driverless = await f.service.updateDevice(
    updated.id,
    edit(updated, { address: 'ipps://new.local/ipp/print' }),
  );
  expect(run.mock.calls).toEqual([
    [
      'lpadmin',
      [
        '-h',
        'localhost:631',
        '-p',
        driverless.target,
        '-E',
        '-v',
        driverless.address,
        '-m',
        'everywhere',
        '-o',
        'printer-is-shared=false',
      ],
    ],
  ]);
  expect(driverless.target).toMatch(/^owp_[a-f0-9]{32}$/);
  expect(driverless.target).not.toBe(first.target);
});

it('reserves a fresh CUPS queue before creation and through failed-probe cleanup', async () => {
  let queueCreated!: (queue: string) => void;
  const creating = new Promise<string>((resolve) => {
    queueCreated = resolve;
  });
  let continueProbe!: () => void;
  const created = new Promise<void>((resolve) => {
    continueProbe = resolve;
  });
  const run = vi.fn(async (tool: string, args: string[]) => {
    if (tool === 'lpadmin' && args[2] === '-p') {
      queueCreated(args[3]);
      await created;
    }
    return '';
  });
  const request = vi
    .fn()
    .mockResolvedValueOnce(printerAttributes)
    .mockRejectedValueOnce(new Error('Probe failed'));
  const provider = new HardwareProvider('localhost:631', run, request);
  f = await fixture({ provider, mode: 'hardware' });
  const input = { kind: 'printer', name: 'Printer', location: '', address: 'cups://Old' } as const;
  const printer = await f.service.addDevice(input);
  const updating = f.service.updateDevice(
    printer.id,
    edit(printer, { address: 'ipp://new.local' }),
  );
  const failure = expect(updating).rejects.toThrow('Unable to retrieve print options');
  const queue = await creating;
  try {
    await expect(f.service.addDevice({ ...input, address: `cups://${queue}` })).rejects.toThrow(
      'already configured',
    );
    expect(run.mock.calls).toHaveLength(2);
  } finally {
    continueProbe();
    await failure;
  }
  expect(run.mock.calls[2]).toEqual(['lpadmin', ['-h', 'localhost:631', '-x', queue]]);
  expect(f.store.devices('hardware')).toEqual([printer]);
});

it('rejects a legacy upload if the printer changes before the file has arrived', async () => {
  const provider = new DemoProvider();
  const print = vi.spyOn(provider, 'print');
  f = await fixture({ provider });
  const printer = f.store.devices('demo').find((device) => device.kind === 'printer')!;
  const origin = await f.app.listen({ host: '127.0.0.1', port: 0 });
  const document = await pdf();
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(document)], { type: 'application/pdf' }), 'sample.pdf');
  form.set('deviceId', printer.id);
  form.set('options', JSON.stringify(printOptions));
  const encoded = new Request(`${origin}/api/print`, { method: 'POST', body: form });
  const body = Buffer.from(await encoded.arrayBuffer());
  const split = body.indexOf(document) + 8;
  const accepted = once(f.app.server, 'request');
  const upload = httpRequest(encoded.url, {
    method: encoded.method,
    headers: {
      ...f.headers,
      'content-type': encoded.headers.get('content-type')!,
      'content-length': body.length,
    },
  });
  const result = once(upload, 'response');
  upload.write(body.subarray(0, split));
  const [incoming] = await accepted;
  try {
    await vi.waitFor(() => expect(incoming.readableFlowing).toBe(true));
    await f.service.updateDevice(printer.id, edit(printer, { address: 'demo://new-printer' }));
  } finally {
    upload.end(body.subarray(split));
  }
  const [response] = await result;
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  expect(response.statusCode).toBe(409);
  expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({
    code: 'device_address_changed',
  });
  expect(print).not.toHaveBeenCalled();
  expect(f.store.jobs('demo')).toEqual([]);
});

it('checks the selected destination for uploaded and saved prints and scans', async () => {
  const provider = new DemoProvider();
  const print = vi.spyOn(provider, 'print');
  f = await fixture({ provider });
  const [printer, scanner] = f.store.devices('demo');
  const updated = await f.service.updateDevice(
    printer.id,
    edit(printer, { address: 'demo://replacement-printer' }),
  );
  const document = await pdf();
  const upload = async (deviceAddress: string) => {
    const form = new FormData();
    form.set('deviceId', printer.id);
    form.set('deviceAddress', deviceAddress);
    form.set('options', JSON.stringify(printOptions));
    form.set(
      'file',
      new Blob([new Uint8Array(document)], { type: 'application/pdf' }),
      'sample.pdf',
    );
    const encoded = new Request('http://localhost/api/print', { method: 'POST', body: form });
    return f!.app.inject({
      method: 'POST',
      url: '/api/print',
      headers: { ...f!.headers, 'content-type': encoded.headers.get('content-type')! },
      payload: Buffer.from(await encoded.arrayBuffer()),
    });
  };
  const stale = await upload(printer.address);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().code).toBe('device_address_changed');
  const current = await upload(updated.address);
  expect(current.statusCode).toBe(201);
  expect(print.mock.calls[0][0].address).toBe(updated.address);
  const saved = await f.app.inject({
    method: 'POST',
    url: `/api/jobs/${current.json().id}/print`,
    headers: f.headers,
    payload: { deviceId: printer.id, deviceAddress: printer.address, options: printOptions },
  });
  expect(saved.statusCode).toBe(409);
  expect(saved.json().code).toBe('device_address_changed');
  expect(print).toHaveBeenCalledTimes(1);

  await f.service.updateDevice(
    scanner.id,
    edit(scanner, { address: 'demo://replacement-scanner' }),
  );
  const scan = await f.app.inject({
    method: 'POST',
    url: '/api/scans',
    headers: f.headers,
    payload: { deviceId: scanner.id, deviceAddress: scanner.address, options: scanOptions },
  });
  expect(scan.statusCode).toBe(409);
  expect(scan.json().code).toBe('device_address_changed');
  expect(f.store.jobs('demo')).toHaveLength(1);
});

it('blocks address changes throughout print preflight and while a submission is unconfirmed', async () => {
  const provider = new DemoProvider();
  let release!: (device: Device) => void;
  const probe = new Promise<Device>((resolve) => {
    release = resolve;
  });
  f = await fixture({ provider });
  const printer = f.store.devices('demo')[0];
  vi.spyOn(provider, 'inspect').mockReturnValueOnce(probe);
  vi.spyOn(provider, 'print').mockRejectedValueOnce(new Error('unconfirmed'));
  const pending = f.service.print(
    printer.id,
    await pdf(),
    'application/pdf',
    'sample.pdf',
    printOptions,
  );
  const change = () =>
    f!.service.updateDevice(
      printer.id,
      edit(f!.service.device(printer.id), { address: 'demo://replacement' }),
    );
  try {
    await expect(change()).rejects.toThrow('in use');
  } finally {
    release(printer);
  }
  const job = await pending;
  expect(job.status).toBe('unknown');
  await expect(change()).rejects.toThrow('unconfirmed jobs');
  await f.service.updateDevice(printer.id, edit(printer, { name: 'Updated label' }));
  expect(f.service.job(job.id).deviceName).toBe(printer.name);
  await f.service.deleteJob(job.id);
  await expect(change()).resolves.toMatchObject({ id: printer.id });
});

it('protects the scanner and the requested destination during a failed probe, then allows a retry', async () => {
  const provider = new DemoProvider();
  f = await fixture({ provider });
  const [printer, scanner] = f.store.devices('demo');
  const input = edit(scanner, { address: 'demo://replacement' });
  let fail!: (error: Error) => void;
  const probe = new Promise<Device>((_resolve, reject) => {
    fail = reject;
  });
  vi.spyOn(provider, 'add').mockReturnValueOnce(probe);
  const pending = f.service.updateDevice(scanner.id, input);
  try {
    await expect(f.service.updateDevice(scanner.id, input)).rejects.toThrow('in progress');
    await expect(f.service.addDevice({ ...scanner, address: input.address })).rejects.toThrow(
      'already configured',
    );
    await expect(
      f.service.updateDevice(printer.id, edit(printer, { address: input.address })),
    ).rejects.toThrow('already configured');
    expect(() => f!.service.scan(scanner.id, scanOptions)).toThrow('in progress');
    await expect(f.service.scanSources(scanner.id)).rejects.toThrow('in progress');
    expect(() => f!.service.deleteDevice(scanner.id)).toThrow('in progress');
  } finally {
    fail(new AppError(502, 'Probe failed'));
  }
  await expect(pending).rejects.toThrow('Probe failed');
  expect(f.service.device(scanner.id)).toEqual(scanner);
  const job = f.service.scan(scanner.id, scanOptions);
  await expect(f.service.updateDevice(scanner.id, input)).rejects.toThrow('in use');
  await f.service.cancel(job.id);
  await expect(f.service.updateDevice(scanner.id, input)).resolves.toMatchObject({
    id: scanner.id,
    address: input.address,
  });
});

it('probes the exact new SANE ID and refreshes source constraints only after a successful change', async () => {
  const run = vi.fn(async (_tool: string, args: string[]) => {
    const target = args[1];
    if (target === 'sane:missing') throw new AppError(502, 'Probe failed');
    const dpi = target === 'sane:old' ? 150 : 600;
    return `  --resolution ${dpi}dpi [${dpi}]\n  --mode Gray [Gray]\n`;
  });
  const provider = new HardwareProvider('localhost:631', run);
  f = await fixture({ provider, mode: 'hardware' });
  const scanner = await f.service.addDevice({
    name: 'Scanner',
    location: '',
    kind: 'scanner',
    address: 'sane:old',
  });
  run.mockClear();
  const change = (address: string) =>
    f!.service.updateDevice(scanner.id, edit(scanner, { address }));
  await expect(change('demo://scanner')).rejects.toThrow('demo mode');
  expect(run).not.toHaveBeenCalled();
  await expect(change('sane:missing')).rejects.toThrow('Probe failed');
  expect(f.service.device(scanner.id)).toEqual(scanner);
  expect(await f.service.scanSources(scanner.id)).toMatchObject({ resolutions: [150] });
  const updated = await change('sane:new');
  expect(updated.target).toBe('sane:new');
  expect(
    run.mock.calls.some(
      ([tool, args]) =>
        tool === 'scanimage' && args[1] === 'sane:new' && args.includes('--all-options'),
    ),
  ).toBe(true);
  run.mockClear();
  expect(await f.service.scanSources(scanner.id)).toMatchObject({ resolutions: [600] });
  expect(run).not.toHaveBeenCalled();
});
