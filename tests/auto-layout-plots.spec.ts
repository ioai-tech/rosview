import { test, expect } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForRosviewReady } from './helpers/rosview';

/**
 * A teleop robot recording (three 30 Hz cameras, two JointState topics, an Imu) behind a 20 Mbps
 * link, opened with the default auto layout:
 * - Creates a single primary Plot (/joint_states) sharing a 50/50 row with Raw Messages.
 * - On paused open, does not trigger background full-file Range scans for the Plot.
 * - During playback, streams points passively as frames arrive and renders cleanly.
 */
const SECONDS = 12;
const here = path.dirname(fileURLToPath(import.meta.url));

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let dir: string;
let server: ChildProcess;
let origin: string;
let fileSize: number;

test.beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'rosview-plots-'));
  const file = path.join(dir, 'robot.mcap');
  execFileSync('node', [path.join(here, '../scripts/gen-test-mcap-stream-3cam.mjs'), file, String(SECONDS), '40'], {
    stdio: 'ignore',
  });
  fileSize = statSync(file).size;
  server = spawn('node', [path.join(here, '../scripts/throttled-range-server.mjs'), dir, '--port', '0', '--mbps', '20'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  origin = await new Promise<string>((resolve, reject) => {
    server.once('exit', (code) => reject(new Error(`range server exited (${code})`)));
    server.stdout!.on('data', (data: Buffer) => {
      const m = /on :(\d+)/.exec(data.toString());
      if (m) resolve(`http://127.0.0.1:${m[1]}`);
    });
  });
});

test.afterAll(() => {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
});

test('auto-layout pairs one primary Plot 50/50 with RawMessages and streams passively during playback', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    (window as unknown as { __rosviewHostProps: unknown }).__rosviewHostProps = {
      preferAutoLayout: true,
      preferencePersistence: 'off',
      layoutPersistence: 'off',
    };
  });
  await fetch(`${origin}/__log`, { method: 'DELETE' });
  await page.goto(`/?url=${encodeURIComponent(`${origin}/robot.mcap`)}`);
  await waitForRosviewReady(page);

  const plots = page.getByTestId('plot-panel');
  await expect(plots).toHaveCount(1, { timeout: 30_000 });
  const rawPanels = page.locator('[data-panel-type="RawMessages"]');
  await expect(rawPanels).toHaveCount(1, { timeout: 30_000 });

  // Plot and RawMessages sit side-by-side on the same row at ~50/50 width.
  const plotBox = (await plots.first().boundingBox())!;
  const rawBox = (await rawPanels.first().boundingBox())!;
  expect(Math.abs(plotBox.y - rawBox.y)).toBeLessThan(12);
  expect(Math.abs(plotBox.width - rawBox.width)).toBeLessThan(40);

  // Primary measured JointState topic is selected and receives the initial backfill point.
  const picker = plots.first().getByRole('combobox').first();
  await expect(picker).toContainText('/joint_states');
  expect((await picker.boundingBox())!.width).toBeGreaterThanOrEqual(100);

  const chart = plots.first().getByTestId('plot-chart');
  await expect
    .poll(async () => Number(await chart.getAttribute('data-point-count')), { timeout: 30_000 })
    .toBeGreaterThan(0);
  await expect(chart).toHaveAttribute('data-loading', 'false');

  // Paused open must not scan the whole file for the Plot panel.
  await page.waitForTimeout(2_000);
  const pausedLog = (await (await fetch(`${origin}/__log`)).json()) as Array<{ start: number; end: number }>;
  const pausedBytes = pausedLog.reduce((n, r) => n + (r.end - r.start + 1), 0);
  expect(pausedBytes).toBeLessThan(fileSize * 0.35);

  const pointsBeforePlay = Number(await chart.getAttribute('data-point-count'));

  // Playing grows the plotted segment incrementally with zero errors.
  await page.getByRole('button', { name: 'Play playback' }).click();
  await expect
    .poll(async () => Number(await chart.getAttribute('data-point-count')), { timeout: 20_000 })
    .toBeGreaterThan(pointsBeforePlay * 10);
  await page.getByRole('button', { name: 'Pause playback' }).click();
  await expect(page.getByText('No numeric data found')).toHaveCount(0);
});
