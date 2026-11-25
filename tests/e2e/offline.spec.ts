import { expect, test } from '@playwright/test';

test('M0/M5 E2E: loads offline-capable app, runs full demo pipeline, asserts zero external network requests', async ({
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

  // Run full pipeline with synthetic US W-2 + Form 1040 + FR Avis packet
  await page.getByRole('button', { name: 'Demo Packet', exact: true }).click();
  await expect(page.getByText(/Loaded 3 document\(s\)/)).toBeVisible({ timeout: 30_000 });

  // Switch to Entities & Roles tab and verify navigation works
  await page.getByRole('button', { name: '2. Entities & Roles', exact: true }).click();
  await expect(page.getByText('Session Entities & Role Assignment')).toBeVisible();

  // Switch to Export for LLM tab and verify rendered Markdown tables, live settings reactivity, + Raw Markdown toggle
  await page.getByRole('button', { name: '3. Export for LLM', exact: true }).click();
  await expect(page.getByText('Verification Gate PASSED')).toBeVisible();
  await expect(page.locator('.md-rendered table').first()).toBeVisible();
  await expect(page.getByText('[[TAXPAYER]]').first()).toBeVisible();
  await expect(page.locator('.md-preview-body')).toContainText('Anonymized Tax Packet');

  // Toggle export settings checkboxes and verify live reactive preview updates
  await page.getByLabel(/Include PROMPT\.md/).click();
  await expect(page.locator('.md-preview-body')).not.toContainText('Anonymized Tax Packet');
  await page.getByLabel(/Include PROMPT\.md/).click();
  await expect(page.locator('.md-preview-body')).toContainText('Anonymized Tax Packet');

  await page.getByLabel(/Round amounts/).click();
  await expect(page.locator('.md-preview-body')).toContainText('$128,400');
  await expect(page.locator('.md-preview-body')).not.toContainText('$128,400.00');
  await page.getByLabel(/Round amounts/).click();

  await page.getByRole('button', { name: 'Raw Markdown', exact: true }).click();
  await expect(page.locator('pre.md-raw')).toBeVisible();
  await page.getByRole('button', { name: 'Rendered', exact: true }).click();
  await expect(page.locator('.md-rendered table').first()).toBeVisible();

  // Switch to Re-identify Text tab and verify round-trip restoration
  await page.getByRole('button', { name: '4. Re-identify Text', exact: true }).click();
  await page.locator('textarea').fill('Taxpayer [[TAXPAYER]] has SSN [[SSN_TAXPAYER]].');
  await expect(page.getByText('Taxpayer Sophia Laurent has SSN 987-65-4320.')).toBeVisible();

  expect(externalRequests).toEqual([]);
});
