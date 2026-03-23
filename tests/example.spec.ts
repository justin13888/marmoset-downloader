import { test, expect } from '@playwright/test';

// Smoke test: verify Marmoset loads (requires a valid session in playwright/.auth/session.json)
test('marmoset loads course list', async ({ page }) => {
  await page.goto('/');
  // Should not be redirected to CAS login
  expect(page.url()).not.toContain('cas.uwaterloo.ca');
  // Should have a table of courses
  await expect(page.locator('table')).toBeVisible();
});
