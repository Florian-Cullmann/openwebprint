import { expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { PDFDocument } from 'pdf-lib';
import type { Job } from '@openwebprint/shared';
import { isolatedTest } from './isolated-server';

const test = isolatedTest();
test('selects actual size, explains clipping and keeps the mode in Jobs (real API, demo provider)', async ({
  page,
}) => {
  const width = (100 * 72) / 25.4;
  const title = '100 mm reference.pdf';
  const pdf = await PDFDocument.create();
  pdf.addPage([width, 172]).drawText('100 mm wide', { x: 24, y: 120, size: 18 });

  await page.goto('/overview');
  await page.getByRole('button', { name: 'Try demo', exact: true }).click();
  await page.getByRole('button', { name: 'Print', exact: true }).first().click();
  await page.getByLabel('Select document', { exact: true }).setInputFiles({
    name: title,
    mimeType: 'application/pdf',
    buffer: Buffer.from(await pdf.save()),
  });
  const scaling = page.getByRole('combobox', { name: 'Scaling', exact: true });
  const submit = page.getByRole('button', { name: 'Start demo print', exact: true });
  await expect(submit).toBeEnabled();
  await expect(scaling).toHaveValue('fit-to-page');
  const clipping = page.getByText('Content outside the printable area may be clipped', {
    exact: false,
  });
  await expect(clipping).toHaveCount(0);
  await scaling.selectOption('actual-size');
  await expect(scaling).toHaveValue('actual-size');
  await expect(clipping).toBeVisible();
  await expect(
    page.getByText('Does not show sheet layout or printer margins.', { exact: false }),
  ).toBeVisible();

  await scaling.scrollIntoViewIfNeeded();
  const a11y = await new AxeBuilder({ page }).analyze();
  expect(a11y.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))).toEqual(
    [],
  );
  expect(
    await page
      .getByRole('dialog')
      .evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth + 1),
  ).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  const response = page.waitForResponse(
    (res) => res.url().endsWith('/api/print') && res.request().method() === 'POST',
  );
  await submit.click();
  const result = await response;
  expect(result.status()).toBe(201);
  const job: Job = await result.json();
  expect(job.options).toMatchObject({ scaling: 'actual-size' });
  const retained = await PDFDocument.load(
    await (await page.request.get(`/api/jobs/${job.id}/pdf`)).body(),
  );
  expect(retained.getPage(0).getWidth()).toBeCloseTo(width);
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.goto('/jobs');
  await expect(page.getByRole('row').filter({ hasText: title })).toContainText(
    'Actual size (100%)',
  );
});
