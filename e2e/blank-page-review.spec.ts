import { expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { Job } from '@openwebprint/shared';
import { blankScanId, seedBlankPageBrowser } from '../apps/server/test/blank-page-fixture.js';
import { isolatedTest } from './isolated-server';

const test = isolatedTest(seedBlankPageBrowser);
const jobUrl = `/api/jobs/${blankScanId}`;
const edits = `/api/scans/${blankScanId}/pages`;
const headers = { 'x-openwebprint': '1' };

test('reviews, cancels and confirms blank-page removal with a full-size preview (synthetic duplex scan)', async ({
  page,
}) => {
  await page.goto('/scans');
  await page.getByRole('button', { name: /Open scan preview: Sample duplex scan/ }).click();
  const cards = page.locator('[data-page-id]');
  const checkButton = page.getByRole('button', { name: 'Check for blank pages', exact: true });
  const firstBlank = page.getByRole('checkbox', { name: 'Suggested blank page 2', exact: true });
  const secondBlank = page.getByRole('checkbox', { name: 'Suggested blank page 4', exact: true });
  const review = page.getByRole('button', { name: 'Remove selected pages', exact: true });
  const checkRequests = /\/blank-pages\?/;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(checkRequests, async (route) => {
    await gate;
    await route.abort().catch(() => {});
  });
  try {
    await checkButton.click();
    await expect(page.getByRole('progressbar', { name: 'Blank page check' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel check', exact: true }).click();
    await expect(page.getByText('Blank page check canceled.')).toBeVisible();
    await expect(cards).toHaveCount(4);
  } finally {
    release();
    await page.unrouteAll({ behavior: 'wait' });
  }

  await checkButton.click();
  await expect(firstBlank).toBeVisible();
  await expect(firstBlank).not.toBeChecked();
  await expect(secondBlank).not.toBeChecked();
  await expect(review).toBeDisabled();
  await page.getByRole('combobox', { name: 'Sensitivity', exact: true }).selectOption('low');
  await expect(secondBlank).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Sensitivity', exact: true }).selectOption('standard');
  await expect(secondBlank).toBeVisible();
  const thumbnail = await cards
    .nth(1)
    .getByAltText('Scanned page 2', { exact: true })
    .elementHandle();
  await page.getByRole('button', { name: 'Preview page 2', exact: true }).click();
  await expect(cards.nth(1)).toBeHidden();
  expect(await thumbnail.evaluate((image) => image.isConnected)).toBe(true);
  const preview = page.getByRole('img', { name: 'Scanned page 2', exact: true });
  await expect
    .poll(() =>
      preview.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]),
    )
    .toEqual([300, 400]);
  await page.getByRole('button', { name: 'Show actual size', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Preview page 2', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back to pages', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Preview page 2', exact: true })).toBeFocused();
  expect(await thumbnail.evaluate((image) => image.isConnected)).toBe(true);
  await firstBlank.check();
  await secondBlank.check();
  await secondBlank.uncheck();
  await review.click();
  await expect(cards).toHaveCount(4);
  await page.getByRole('button', { name: 'Keep reviewing', exact: true }).click();
  await expect(firstBlank).toBeChecked();
  await expect(review).toBeFocused();
  const a11y = await new AxeBuilder({ page }).analyze();
  expect(
    a11y.violations.filter(({ impact }) => impact === 'critical' || impact === 'serious'),
  ).toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
    ),
  ).toBe(true);
  await review.click();
  await page.getByRole('button', { name: 'Confirm removal of 1 page', exact: true }).click();
  await expect(cards).toHaveCount(3);
  const updated = (await (await page.request.get(jobUrl)).json()) as Job;
  expect(updated.pages!.map(({ id }) => id.slice(-2))).toEqual(['01', '03', '04']);
  await expect(firstBlank).toHaveCount(0);
});

test('keeps confirmations with a fast browser clock and invalidates them after a concurrent edit', async ({
  page,
}) => {
  const scan = (await (await page.request.get(jobUrl)).json()) as Job;
  const cropped = scan.pages!.map((page) => ({
    ...page,
    crop: { x: 200, y: 200, width: 100, height: 100 },
  }));
  const saved = await page.request.post(edits, {
    headers,
    data: { pages: cropped, revision: scan.scanRevision },
  });
  expect(saved.ok()).toBe(true);
  const current = (await saved.json()) as Job;
  await page.addInitScript((expiresAt) => {
    const now = Date.now;
    const offset = Date.parse(expiresAt) + 120_000 - now();
    Date.now = () => now() + offset;
  }, current.expiresAt!);
  const pollUrl = jobUrl + '?requireFile=1';
  const firstPoll = page.waitForResponse((response) => response.url().endsWith(pollUrl));
  await page.goto('/scans');
  await page.getByRole('button', { name: /Open scan preview: Sample duplex scan/ }).click();
  await page.getByRole('button', { name: 'Check for blank pages', exact: true }).click();
  const suggestions = page.getByRole('checkbox', { name: /^Suggested blank page/ });
  await expect(suggestions).toHaveCount(4);
  for (const candidate of await suggestions.all()) await candidate.check();
  await expect(
    page.getByRole('button', { name: 'Remove selected pages', exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByText('A scan must keep at least one page.', { exact: true }),
  ).toBeVisible();
  await suggestions.first().uncheck();
  await page.getByRole('button', { name: 'Remove selected pages', exact: true }).click();
  expect((await firstPoll).status()).toBe(200);
  // A second poll means the first left the review active despite the browser clock.
  await page.waitForRequest((request) => request.url().endsWith(pollUrl));
  const confirmation = page.getByRole('button', {
    name: 'Confirm removal of 3 pages',
    exact: true,
  });
  await expect(confirmation).toBeVisible();
  const edit = await page.request.post(edits, {
    headers,
    data: {
      pages: [...cropped].reverse(),
      revision: current.scanRevision,
    },
  });
  expect(edit.ok()).toBe(true);
  await expect(page.getByText('This scan changed. Reopen it before editing.')).toBeVisible({
    timeout: 10_000,
  });
  await expect(suggestions).toHaveCount(0);
  await expect(confirmation).toHaveCount(0);
  expect(((await (await page.request.get(jobUrl)).json()) as Job).pages).toEqual(
    [...cropped].reverse(),
  );
});
