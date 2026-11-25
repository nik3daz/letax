import { expect, test } from '@playwright/test';

test('M0–M10 E2E: offline 4-step preparer journey (Intake → Unified Review → Export Bundle → Dual-Model Compare & Text Q&A) with zero external network requests', async ({
  page,
  context,
}) => {
  const externalRequests: string[] = [];

  page.on('request', (req) => {
    const url = req.url();
    if (
      !url.startsWith('http://127.0.0.1:4173') &&
      !url.startsWith('http://localhost:4173') &&
      !url.startsWith('blob:') &&
      !url.startsWith('data:')
    ) {
      externalRequests.push(url);
    }
  });

  await page.goto('/');
  await expect(page.getByText('CSP Locked')).toBeVisible();
  await expect(page.getByText('Worker OK')).toBeVisible();

  // Wait for PWA service worker to install and pre-cache local vendor assets before going offline
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.ready;
    }
  });

  // Go offline after initial static bundle + SW pre-cache load
  await context.setOffline(true);
  await expect(page.getByText('Offline Verified')).toBeVisible();

  // Step 1 -> Step 2: Load synthetic demo case (3 US/FR PDFs + 1 XLSX Lead Sheet)
  await page.getByRole('button', { name: 'Demo Packet', exact: true }).click();
  await expect(page.getByText(/Loaded 4 document\(s\)/)).toBeVisible({ timeout: 30_000 });

  // Step 2: Verify unified Review sub-views (Document Viewer & Entities & Roles)
  await page.getByRole('button', { name: /Entities & Roles/ }).click();
  await expect(page.getByText('Session Entities & Role Assignment')).toBeVisible();

  // Step 3: Switch to Export Bundle and verify BOTH Text Gate & XLSX Gate pass offline
  await page.getByRole('button', { name: '3. Export Bundle', exact: true }).click();
  await expect(page.getByText('Verification Gate PASSED', { exact: true })).toBeVisible();
  await expect(page.getByText('XLSX Verification Gate PASSED', { exact: true })).toBeVisible();
  await expect(page.locator('.md-rendered table').first()).toBeVisible();
  await expect(page.getByText('[[TAXPAYER]]').first()).toBeVisible();
  await expect(page.locator('.md-preview-body')).toContainText('Anonymized Tax Packet');

  // Toggle live Export Settings checkboxes & verify immediate reactivity
  await page.getByLabel(/Include PROMPT\.md/).click();
  await expect(page.locator('.md-preview-body')).not.toContainText('Anonymized Tax Packet');
  await page.getByLabel(/Include PROMPT\.md/).click();
  await expect(page.locator('.md-preview-body')).toContainText('Anonymized Tax Packet');

  await page.getByLabel(/Round amounts/).click();
  await expect(page.locator('.md-preview-body')).toContainText('$128,400');
  await expect(page.locator('.md-preview-body')).not.toContainText('$128,400.00');
  await page.getByLabel(/Round amounts/).click();

  // Toggle Rendered <-> Raw Markdown and Lead Sheet Grid preview
  await page.getByRole('button', { name: 'Raw Markdown', exact: true }).click();
  await expect(page.locator('pre.md-raw')).toBeVisible();
  await page.getByRole('button', { name: 'Rendered', exact: true }).click();
  await page.getByRole('button', { name: /Lead Sheet Grid/ }).click();
  await expect(page.locator('.md-rendered table').first()).toBeVisible();

  // Step 4: Verify Two-Model Compare (ChatGPT vs. Gemini) exception resolution flow
  await page.getByRole('button', { name: '4. Verify & Restore', exact: true }).click();
  await page.getByRole('button', { name: 'Simulate ChatGPT vs. Gemini Demo', exact: true }).click();
  await expect(page.getByText('CONFLICT').first()).toBeVisible();
  await expect(page.getByText('ONE-SIDED').first()).toBeVisible();
  await page.getByRole('button', { name: 'Use A' }).first().click();
  await expect(page.getByRole('button', { name: 'Download Merged leadsheet_final.xlsx' })).toBeEnabled();

  // Secondary Utility: Plain-Text Q&A Re-identification round-trip
  await page.getByRole('button', { name: 'Text Q&A', exact: true }).click();
  await page.locator('textarea').fill('Taxpayer [[TAXPAYER]] has SSN [[SSN_TAXPAYER]].');
  await expect(page.getByText('Taxpayer Sophia Laurent has SSN 987-65-4320.')).toBeVisible();

  expect(externalRequests).toEqual([]);
});
