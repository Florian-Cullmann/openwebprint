import { expect } from '@playwright/test';
import type { Snapshot } from '@openwebprint/shared';
import { isolatedTest } from './isolated-server';

const test = isolatedTest();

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
