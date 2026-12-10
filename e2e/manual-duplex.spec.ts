import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApp } from '../apps/server/src/app.js';
import { readConfig } from '../apps/server/src/config.js';
import { ManualDuplexScanner } from '../apps/server/test/manual-duplex-fixture.js';

test('reopens the first pass, reviews mismatched pairs and saves every page', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'owp-duplex-'));
  const config = readConfig({ DATA_DIR: directory, MODE: 'demo', COOKIE_SECURE: 'false' });
  const provider = new ManualDuplexScanner([
    { side: 'Front', sheets: [1, 2, 3] },
    { side: 'Back', sheets: [2, 1] },
  ]);
  const { app, workspace } = await createApp(config, { provider, background: false });
  try {
    await workspace.tryDemo();
    config.origin = await app.listen({ host: '127.0.0.1', port: 0 });
    await page.goto(config.origin + '/scans');
    await page.getByRole('button', { name: 'New scan', exact: true }).click();
    const source = page.getByRole('combobox', { name: 'Paper source' });
    await source.selectOption('ADF Duplex');
    await expect(page.getByRole('checkbox', { name: 'Manual two-sided scan' })).toHaveCount(0);
    await source.selectOption('ADF');
    await page.getByRole('checkbox', { name: 'Manual two-sided scan' }).check();
    await page.getByRole('button', { name: 'Scan fronts' }).click();
    await expect(page.getByRole('heading', { name: 'Reload the feeder' })).toBeVisible();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Close', exact: true })
      .last()
      .click();
    await page.reload();
    await page.getByRole('button', { name: /^Open scan preview:/ }).click();
    await page.getByRole('button', { name: 'Scan backs', exact: true }).click();
    await page.getByLabel('Back-side order').selectOption('reverse');
    await page.getByLabel('Rotate backs clockwise').selectOption('90');
    const preview = page.getByRole('region', { name: 'Paired page preview' });
    await expect(preview.getByText('Back side · 2')).toBeVisible();
    await preview.getByRole('button', { name: 'Next sheet' }).click();
    await preview.getByRole('button', { name: 'Next sheet' }).click();
    await expect(preview.getByText('No page')).toBeVisible();
    const save = page.getByRole('button', { name: 'Save page pairs' });
    await expect(save).toBeDisabled();
    await page.getByRole('checkbox', { name: 'Keep all unmatched pages in the PDF' }).check();
    const accessibility = await new AxeBuilder({ page }).analyze();
    expect(
      accessibility.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? '')),
    ).toEqual([]);
    await save.click();
    await expect(
      page.getByRole('list', { name: 'Scanned pages' }).locator('[data-page-id]'),
    ).toHaveCount(5);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
