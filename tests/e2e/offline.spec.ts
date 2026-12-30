import { expect, test } from '@playwright/test';

test('Simple Mode (Danielle) & Debug/Advanced 4-step offline E2E with zero non-HF external requests', async ({
  page,
  context,
}) => {
  const unexpectedExternalRequests: string[] = [];

  page.on('request', (req) => {
    const url = req.url();
    const isLocal =
      url.startsWith('http://127.0.0.1:4173') ||
      url.startsWith('http://localhost:4173') ||
      url.startsWith('blob:') ||
      url.startsWith('data:');
    const isStaticHfWeight =
      url.startsWith('https://huggingface.co/') ||
      url.includes('.hf.co/') ||
      url.includes('.huggingface.co/');
    if (!isLocal && !isStaticHfWeight) {
      unexpectedExternalRequests.push(url);
    }
  });

  // Block HuggingFace in Playwright so offline E2E runs deterministically & fast without downloading 278MB
  await context.route(/https:\/\/([^/]*\.)?(huggingface\.co|hf\.co)\//, (route) => route.abort());

  await page.goto('/');

  // 1. Verify default Simple Mode is clean and non-technical (only 3 steps, discreet version badge, no Vault/CSP/SALY clutter)
  await expect(page.getByText(/^v\d+\.\d+\.\d+$/)).toBeVisible();
  await expect(page.getByRole('button', { name: '1. Add Files', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '2. Review & Draw', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '3. Download & Copy', exact: true })).toBeVisible();
  await expect(page.getByText('Drop your PDFs or scans here')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Vault', exact: true })).toHaveCount(0);

  // Wait for PWA service worker to install and pre-cache local vendor assets before going offline
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.ready;
    }
  });

  // Go offline after initial static bundle + SW pre-cache load
  await context.setOffline(true);

  // 2. Toggle Debug Mode ON to verify full advanced preparer flow (Demo Packet + Entities + Export + Step 4 + Text Q&A)
  await page.getByRole('button', { name: 'Debug', exact: true }).click();
  await expect(page.getByText('CSP Locked')).toBeVisible();
  await expect(page.getByText('Offline Verified')).toBeVisible();
  await expect(page.getByText('Worker OK')).toBeVisible();

  await page.getByRole('button', { name: 'Demo Packet', exact: true }).click();
  await expect(page.getByText(/Loaded 4 document\(s\)/)).toBeVisible({ timeout: 30_000 });

  // Switch back to Simple Mode and test interactive dark redaction box drawing + custom label editing + Download/Copy!
  await page.getByRole('button', { name: 'Debug: ON', exact: true }).click();
  await expect(page.locator('[data-redaction-box]').first()).toBeVisible();

  // Draw a custom redaction box on the PDF canvas and edit its label
  await page.getByRole('button', { name: '+ Draw Redaction Box', exact: true }).click();
  const canvasBox = await page.locator('[data-page-canvas="true"]').boundingBox();
  expect(canvasBox).not.toBeNull();
  await page.mouse.move(canvasBox!.x + 40, canvasBox!.y + 40);
  await page.mouse.down();
  await page.mouse.move(canvasBox!.x + 160, canvasBox!.y + 70);
  await page.mouse.up();

  const labelInput = page.getByLabel('Text written on redaction box');
  await expect(labelInput).toBeVisible();
  await labelInput.fill('[[CUSTOM_COVER]]');
  await expect(page.locator('[data-redaction-box]', { hasText: '[[CUSTOM_COVER]]' })).toBeVisible();

  // Step 3 (Simple Mode): Download & Copy screen + subtle Edit Log export button
  await page.getByRole('button', { name: '3. Download & Copy', exact: true }).click();
  await expect(page.getByText('✓ Ready to share')).toBeVisible();
  await expect(page.getByRole('button', { name: /Download All 3 Redacted PDFs/ })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Copy Text for ChatGPT / Gemini', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: /Download Edit Log \(\d+\)/ })).toBeVisible();

  // Verify advisory (non-blocking) safety check: un-redacting an item shows warnings but STILL allows Download & Copy
  await page.getByRole('button', { name: '2. Review & Draw', exact: true }).click();
  await page.locator('aside button', { hasText: 'Un-redact' }).first().click();
  await page.getByRole('button', { name: '3. Download & Copy', exact: true }).click();
  await expect(page.getByText(/Heads up — safety check spotted/)).toBeVisible();
  await expect(page.getByRole('button', { name: /Download All 3 Redacted PDFs/ })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Copy Text for ChatGPT / Gemini', exact: true })).toBeEnabled();
  // Re-hide so Debug Mode gate assertion below sees clean state
  await page.getByRole('button', { name: '2. Review & Draw', exact: true }).click();
  await page.locator('aside').getByText(/Show \d+ un-redacted/i).click();
  await page.locator('aside').getByRole('button', { name: 'Hide', exact: true }).first().click();
  await page.getByRole('button', { name: '3. Download & Copy', exact: true }).click();

  // Toggle Debug Mode back ON to verify full M5c–M10 advanced controls still work offline
  await page.getByRole('button', { name: 'Debug', exact: true }).click();
  await expect(page.getByText('Verification Gate PASSED', { exact: true })).toBeVisible();
  await expect(page.getByText('XLSX Verification Gate PASSED', { exact: true })).toBeVisible();
  await expect(page.locator('.md-rendered table').first()).toBeVisible();
  await expect(page.getByText('[[TAXPAYER]]').first()).toBeVisible();

  // Live export settings reactivity
  await page.getByLabel(/Round amounts/).click();
  await expect(page.locator('.md-preview-body')).toContainText('$128,400');
  await expect(page.locator('.md-preview-body')).not.toContainText('$128,400.00');
  await page.getByLabel(/Round amounts/).click();

  // Entities & Roles
  await page.getByRole('button', { name: '2. Review PII & Entities', exact: true }).click();
  await page.getByRole('button', { name: /Entities & Roles/ }).click();
  await expect(page.getByText('Session Entities & Role Assignment')).toBeVisible();

  // Step 4: Two-Model Compare
  await page.getByRole('button', { name: '4. Verify & Restore', exact: true }).click();
  await page.getByRole('button', { name: 'Simulate ChatGPT vs. Gemini Demo', exact: true }).click();
  await expect(page.getByText('CONFLICT').first()).toBeVisible();
  await page.getByRole('button', { name: 'Use A' }).first().click();
  await expect(page.getByRole('button', { name: 'Download Merged leadsheet_final.xlsx' })).toBeEnabled();

  // Text Q&A Re-identification
  await page.getByRole('button', { name: 'Text Q&A', exact: true }).click();
  await page.locator('textarea').fill('Taxpayer [[TAXPAYER]] has SSN [[SSN_TAXPAYER]].');
  await expect(page.getByText('Taxpayer Sophia Laurent has SSN 987-65-4320.')).toBeVisible();

  expect(unexpectedExternalRequests).toEqual([]);
});
