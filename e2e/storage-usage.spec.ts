import { expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { randomUUID } from 'node:crypto';
import { DemoProvider, demoDevices } from '../apps/server/src/providers/demo.js';
import { Store } from '../apps/server/src/store.js';
import { isolatedTest } from './isolated-server';

const test = isolatedTest(async (directory) => {
  const store = new Store(directory);
  try {
    store.set('mode', 'demo');
    store.set('onboarding-phase', 'complete');
    store.set('demo-seeded', 'true');
    const provider = new DemoProvider();
    for (const input of demoDevices) store.putDevice(await provider.add(input, randomUUID()));
  } finally {
    store.close();
  }
});

test('settings distinguish partial, unavailable and stale measurements and link to storage actions', async ({
  page,
}) => {
  await page.route('**/api/storage/usage', (route) =>
    route.fulfill({
      json: {
        measuredAt: '2026-10-28T15:40:00.000Z',
        stale: true,
        documentBytes: 2 * 1024 ** 2,
        documentsPartial: true,
        volumesPartial: false,
        volumes: [
          {
            paths: [
              { path: '/srv/openwebprint/data', kind: 'data' },
              { path: '/srv/openwebprint/data/scans', kind: 'current-scan' },
            ],
            freeBytes: 128 * 1024 ** 2,
            low: true,
          },
          {
            paths: [{ path: '/mnt/older-scans', kind: 'previous-scan' }],
            freeBytes: null,
            low: false,
          },
        ],
      },
    }),
  );
  await page.goto('/settings/general');
  const card = page.getByRole('region', { name: 'Storage usage', exact: true });
  await expect(card).toContainText('Stored documents: 2 MiB (partial estimate)');
  await expect(card).toContainText('128 MiB free on filesystem');
  await expect(card).toContainText('Low space');
  await expect(card).toContainText('Free space unavailable');
  await expect(card).toContainText('Previous scan folder: /mnt/older-scans');
  await expect(card).toContainText('Out of date');
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    ),
  ).toBe(true);
  const accessibility = await new AxeBuilder({ page }).analyze();
  expect(
    accessibility.violations.filter(({ impact }) => impact === 'critical' || impact === 'serious'),
  ).toEqual([]);
  await card.getByRole('link', { name: 'Document retention', exact: true }).click();
  await expect(page).toHaveURL(/#document-retention$/);
  await card.getByRole('link', { name: 'Manage documents in Jobs', exact: true }).click();
  await expect(page).toHaveURL(/\/jobs$/);
});

test('scan warns before a job and does not block a decision to proceed (demo scanner)', async ({
  page,
}) => {
  await page.route('**/api/storage/availability?operation=scan', (route) =>
    route.fulfill({ json: { status: 'low' } }),
  );
  await page.goto('/scans');
  await page.getByRole('button', { name: 'New scan', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const start = dialog.getByRole('button', { name: 'Start demo scan', exact: true });
  await expect(dialog.getByText('Server storage is low.', { exact: false })).toBeVisible();
  await expect(start).toBeEnabled();
  await start.click();
  await expect(dialog.getByText('1 page', { exact: true })).toBeVisible();
});
