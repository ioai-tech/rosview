import { test, expect, type Page } from '@playwright/test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForRosviewReady } from './helpers/rosview';

/**
 * A remote range-backed recording must not trigger background Range request storms for the Plot
 * panel. Paused open reads only the initial frame; playing and seeking passively plot whichever
 * segments playback loads, without downloading unloaded portions of the file.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const SECONDS = 12;
const JPEG_KIB = 40;

test.describe.configure({ mode: 'serial', timeout: 120_000 });

type LogEntry = { start: number; end: number };

let dir: string;
let server: ChildProcess;
let origin: string;
let fileSize: number;

async function rangeLog(): Promise<LogEntry[]> {
  return (await (await fetch(`${origin}/__log`)).json()) as LogEntry[];
}

function requestedBytes(log: LogEntry[]): number {
  return log.reduce((n, r) => n + (r.end - r.start + 1), 0);
}

async function plotPoints(page: Page): Promise<number> {
  return page.evaluate(() =>
    Number(document.querySelector('[data-testid="plot-chart"]')?.getAttribute('data-point-count') ?? 0),
  );
}

test.beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'rosview-plot-window-'));
  const file = path.join(dir, 'robot.mcap');
  execFileSync('node', [path.join(here, '../scripts/gen-test-mcap-stream-3cam.mjs'), file, String(SECONDS), String(JPEG_KIB)], {
    stdio: 'ignore',
  });
  fileSize = statSync(file).size;
  server = spawn('node', [path.join(here, '../scripts/throttled-range-server.mjs'), dir, '--port', '0', '--mbps', '400'], {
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

test('remote plot avoids background Range storms and passively renders loaded playback segments', async ({ page }) => {
  await fetch(`${origin}/__log`, { method: 'DELETE' });
  await page.goto(`/?url=${encodeURIComponent(`${origin}/robot.mcap`)}`);
  await waitForRosviewReady(page);

  await expect(page.getByTestId('plot-chart')).toHaveCount(1, { timeout: 30_000 });
  await expect.poll(() => plotPoints(page), { timeout: 30_000 }).toBeGreaterThan(0);

  // Stay paused: Range activity must settle at a small fraction of the file (no background plot scan).
  await page.waitForTimeout(2_500);
  const pausedLog = await rangeLog();
  const pausedBytes = requestedBytes(pausedLog);
  expect(pausedBytes).toBeLessThan(fileSize * 0.25);

  const initialPoints = await plotPoints(page);

  // Play briefly, then pause: plot accumulates the played segment.
  await page.getByRole('button', { name: 'Play playback' }).click();
  await page.waitForTimeout(1_500);
  await page.getByRole('button', { name: 'Pause playback' }).click();

  await expect.poll(() => plotPoints(page), { timeout: 15_000 }).toBeGreaterThan(initialPoints * 5);
  const afterPlayPoints = await plotPoints(page);

  // Seek to ~75% of the recording while paused: adds the seeked backfill point without loading the middle.
  const track = page.getByTestId('playback-track');
  const box = (await track.boundingBox())!;
  await track.click({ position: { x: box.width * 0.75, y: box.height / 2 } });
  await expect.poll(() => plotPoints(page), { timeout: 15_000 }).toBeGreaterThan(afterPlayPoints);
});
