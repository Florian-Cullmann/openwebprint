import { expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import type { Device, Snapshot } from '@openwebprint/shared';
import { isolatedTest } from './isolated-server';

const test = isolatedTest();

function changeAddress(device: Device, newAddress: string) {
  const { name, location, address } = device;
  return { name, location, address: newAddress, previous: { name, location, address } };
}

test('edit a configured scanner and recover from a conflicting address', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Try demo', exact: true }).click();
  await page.getByRole('link', { name: 'Devices', exact: true }).click();
  const before = (await (await page.request.get('/api/snapshot')).json()) as Snapshot;
  const scanner = before.devices.find((device) => device.kind === 'scanner')!;
  const printer = before.devices.find((device) => device.kind === 'printer')!;
  await page.getByRole('button', { name: `Edit ${scanner.name}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit device' });
  await expect(dialog.getByLabel('Device type')).toBeDisabled();
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(scanner.name);
  await dialog.getByLabel('Name', { exact: true }).fill('Archive scanner');
  await dialog.getByLabel('Location').fill('Archive room');
  await dialog.getByLabel('Demo address').fill(printer.address);
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'This destination is already configured or being added.',
  );
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Archive scanner');
  await dialog.getByLabel('Demo address').fill('demo://archive-scanner');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(dialog).toHaveCount(0);
  await page.reload();
  const row = page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: 'Archive scanner' }) });
  await expect(row).toContainText('Archive room');
  await row.getByText('Connection details').click();
  await expect(row).toContainText('demo://archive-scanner');
  const after = (await (await page.request.get('/api/snapshot')).json()) as Snapshot;
  expect(after.devices.find((device) => device.id === scanner.id)).toMatchObject({
    name: 'Archive scanner',
    kind: 'scanner',
    address: 'demo://archive-scanner',
  });
});

test('requires confirmation of a new destination in an open print dialog', async ({ page }) => {
  await page.goto('/overview');
  await page.getByRole('button', { name: 'Try demo', exact: true }).click();
  await page.getByRole('button', { name: 'Print', exact: true }).first().click();
  const printerId = await page.getByRole('combobox', { name: 'Printer', exact: true }).inputValue();
  const snapshot = (await (await page.request.get('/api/snapshot')).json()) as Snapshot;
  const printer = snapshot.devices.find(({ id }) => id === printerId)!;
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Device address change');
  await page.getByLabel('Select document', { exact: true }).setInputFiles({
    name: 'address-change.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save()),
  });
  const print = page.getByRole('button', { name: 'Start demo print', exact: true });
  await expect(print).toBeEnabled();

  const updatedAddress = 'demo://relocated-printer';
  await expect(
    await page.request.put(`/api/devices/${printer.id}`, {
      headers: { 'x-openwebprint': '1' },
      data: changeAddress(printer, updatedAddress),
    }),
  ).toBeOK();
  await expect(page.getByRole('alert')).toContainText(updatedAddress, { timeout: 15_000 });
  await expect(print).toBeDisabled();
  await page.getByRole('button', { name: 'Use updated printer' }).click();
  await expect(print).toBeEnabled();
  const response = page.waitForResponse(
    (result) => result.url().endsWith('/api/print') && result.request().method() === 'POST',
  );
  await print.click();
  expect((await response).status()).toBe(201);
});

test('reloads scanner capabilities in an open dialog after the address changes', async ({
  page,
}) => {
  await page.goto('/overview');
  await page.getByRole('button', { name: 'Try demo', exact: true }).click();
  await page.getByRole('button', { name: 'Scan', exact: true }).first().click();
  const scannerId = await page.getByRole('combobox', { name: 'Scanner', exact: true }).inputValue();
  const snapshot = (await (await page.request.get('/api/snapshot')).json()) as Snapshot;
  const scanner = snapshot.devices.find(({ id }) => id === scannerId)!;
  const paperSource = page.getByRole('combobox', { name: 'Paper source', exact: true });
  await expect(paperSource.getByRole('option', { name: 'ADF', exact: true })).toHaveCount(1);
  await page.route(`**/api/devices/${scanner.id}/scan-sources*`, (route) =>
    route.fulfill({
      json: {
        sources: [{ name: 'Glass', feeder: false }],
        duplex: false,
        resolutions: [600],
        colorModes: ['Gray'],
      },
    }),
  );

  await expect(
    await page.request.put(`/api/devices/${scanner.id}`, {
      headers: { 'x-openwebprint': '1' },
      data: changeAddress(scanner, 'demo://relocated-scanner'),
    }),
  ).toBeOK();
  await expect(page.getByText('600 dpi', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(paperSource.getByRole('option', { name: 'Glass', exact: true })).toHaveCount(1);
  await expect(paperSource.getByRole('option', { name: 'ADF', exact: true })).toHaveCount(0);
});
