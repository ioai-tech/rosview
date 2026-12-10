import { test, expect } from '@playwright/test';
import { MCAP_BASIC_URL, requireExamplesDir } from './fixturePaths';
import {
  attachBrowserDiagnostics,
  expectDockviewTopic,
  openFixtureByUrl,
} from './helpers/rosview';

test.beforeAll(() => {
  requireExamplesDir();
});

test('production build: Menubar and DropdownMenu stay stable and anchored during playback (issue #126)', async ({
  page,
}) => {
  const diagnostics = attachBrowserDiagnostics(page);
  await openFixtureByUrl(page, MCAP_BASIC_URL, { diagnostics });
  await expectDockviewTopic(page, '/camera/');

  // Start playback so PlaybackBar and panels continuously update while menus are exercised.
  await page.getByRole('button', { name: 'Play playback' }).click();
  await expect(page.getByRole('button', { name: 'Pause playback' })).toBeVisible();

  // Exercise Navbar Menubar triggers (Layout + Language + Theme).
  await page.getByTestId('navbar-layout-menu-trigger').click();
  await expect(page.getByRole('menuitem', { name: 'Export layout' })).toBeVisible();
  const navbarPopperTransform = await page
    .locator('[data-radix-popper-content-wrapper]')
    .first()
    .evaluate((el) => (el as HTMLElement).style.transform);
  expect(navbarPopperTransform).toMatch(/translate\(/);
  expect(navbarPopperTransform).not.toContain('-200%');
  await page.keyboard.press('Escape');

  await page.locator('nav').getByLabel('Select language').first().click();
  await expect(page.getByRole('menuitem', { name: 'English' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Exercise PlaybackBar Menubar triggers (Speed, FPS, Loop) while playing.
  await page.getByTestId('playback-speed-trigger').click();
  await expect(page.getByRole('menuitem', { name: '2x' })).toBeVisible();
  await page.getByRole('menuitem', { name: '2x' }).click();

  await page.getByTestId('playback-fps-trigger').click();
  await expect(page.getByTestId('playback-fps-option-30')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.getByTestId('playback-loop-trigger').click();
  await expect(page.getByTestId('playback-loop-option-once')).toBeVisible();
  await page.keyboard.press('Escape');

  // Exercise TopicRow DropdownMenu in the sidebar while playing.
  const topicMenuButton = page.locator('aside').getByRole('button', { name: /Topic actions/i }).first();
  await expect(topicMenuButton).toBeVisible();
  await topicMenuButton.click();
  await expect(page.getByRole('menuitem', { name: /Copy topic name/i })).toBeVisible();
  await page.keyboard.press('Escape');

  // Let playback run a bit longer to ensure no delayed nested-update errors occur.
  await page.waitForTimeout(1500);

  expect(diagnostics.pageErrors).toEqual([]);
  expect(diagnostics.consoleErrors).toEqual([]);
});
