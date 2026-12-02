import { expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { isolatedTest } from './isolated-server';

// Real API and production bundle with the demo scanner; no physical hardware.
const test = isolatedTest();
async function accessible(page: Page) {
  const result = await new AxeBuilder({ page }).analyze();
  expect(result.violations.filter((v) => ['serious', 'critical'].includes(v.impact ?? ''))).toEqual(
    [],
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test('measures, saves and applies skipped scan edges per paper source (demo scanner)', async ({
  page,
}, info) => {
  await page.goto('/overview');
  if ((await (await page.request.get('/api/session')).json()).onboardingRequired)
    await page.getByRole('button', { name: 'Try demo', exact: true }).click();
  await page.getByRole('button', { name: 'Scan', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  const source = dialog.getByRole('combobox', { name: 'Paper source', exact: true });
  await expect(source).toBeEnabled();
  await source.selectOption('Flatbed');
  await expect(dialog.getByText('The whole scan area is used.', { exact: false })).toBeVisible();
  await expect(dialog.getByText('Scan area: 210 × 297 mm', { exact: false })).toBeVisible();

  await dialog.getByRole('button', { name: 'Adjust edges' }).click();
  const editor = dialog.getByRole('group', { name: 'Edges to skip (mm)' });
  await expect(editor).toContainText('To measure, leave the glass empty and close the lid.');
  await editor.getByRole('button', { name: 'Measure automatically' }).click();
  await expect(editor.getByRole('status')).toHaveText('Measured. Check the values and save.');
  // The simulated page is white up to its edges, so nothing needs skipping.
  for (const edge of ['Top', 'Left', 'Right', 'Bottom'])
    await expect(editor.getByRole('spinbutton', { name: edge })).toHaveValue('0');
  await editor.getByRole('spinbutton', { name: 'Top' }).fill('1.5');
  await editor.getByRole('spinbutton', { name: 'Left' }).fill('2');
  await accessible(page);
  await editor.screenshot({ path: `test-results/${info.project.name}-115-scan-edges-editor.png` });
  await editor.getByRole('button', { name: 'Save edges' }).click();
  await expect(dialog.getByText('Skipped edges: Top 1.5 mm · Left 2 mm.')).toBeVisible();
  await expect(dialog.getByText('Scan area: 208 × 295.5 mm', { exact: false })).toBeVisible();
  await dialog
    .getByText('Skipped edges: Top 1.5 mm · Left 2 mm.')
    .locator('..')
    .screenshot({ path: `test-results/${info.project.name}-115-scan-edges-saved.png` });

  // Edges belong to a paper source; the feeder still uses its whole area.
  await source.selectOption('ADF');
  await expect(dialog.getByText('The whole scan area is used.', { exact: false })).toBeVisible();
  await source.selectOption('Flatbed');
  await expect(dialog.getByText('Skipped edges: Top 1.5 mm · Left 2 mm.')).toBeVisible();

  // The scanned page leaves the skipped edges out: 2 mm and 1.5 mm at 300 dpi.
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/scans',
  );
  await dialog.getByRole('button', { name: 'Start demo scan', exact: true }).click();
  const job = await (await submitted).json();
  let pageId = '';
  await expect
    .poll(async () => {
      const current = await (await page.request.get(`/api/jobs/${job.id}`)).json();
      pageId = current.pages?.[0]?.id ?? '';
      return current.hasFile;
    })
    .toBe(true);
  const image = await (await page.request.get(`/api/scans/${job.id}/pages/${pageId}`)).body();
  expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([2480 - 24, 3508 - 18]);
});
