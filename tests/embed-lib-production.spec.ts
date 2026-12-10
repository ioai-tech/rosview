import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachBrowserDiagnostics } from './helpers/rosview';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const distLibEntry = path.join(repoRoot, 'dist-lib', 'rosview.es.js');
const distLibCss = path.join(repoRoot, 'dist-lib', 'rosview.css');

const embedBundler = (process.env.ROSVIEW_EMBED_BUNDLER ?? 'vite').toLowerCase();
const reactModulesDir = process.env.ROSVIEW_EMBED_REACT_DIR ?? path.join(repoRoot, 'node_modules');
const webpackModulesDir = process.env.ROSVIEW_EMBED_WEBPACK_DIR ?? reactModulesDir;
const expectedReactPrefix = process.env.ROSVIEW_EMBED_EXPECTED_REACT_PREFIX ?? '';
const customMcapPath = process.env.ROSVIEW_EMBED_MCAP_PATH ?? '';
const playbackHoldMs = Number(process.env.ROSVIEW_EMBED_PLAYBACK_MS ?? '2000');

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mcap': 'application/octet-stream',
};

function newestMtimeMs(targetPath: string): number {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const child = path.join(targetPath, ent.name);
    if (ent.isDirectory()) {
      newest = Math.max(newest, newestMtimeMs(child));
    } else {
      newest = Math.max(newest, fs.statSync(child).mtimeMs);
    }
  }
  return newest;
}

function collectJsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectJsFiles(full, out);
    } else if (ent.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

test.describe(`embedded dist-lib production runtime [${embedBundler}] (issue #126)`, () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });

  let workDir = '';
  let server: http.Server | null = null;
  let baseUrl = '';
  let range206Count = 0;

  test.beforeAll(async () => {
    const skipLibRebuild = process.env.ROSVIEW_EMBED_SKIP_LIB_REBUILD === '1';
    const distLibMtime = fs.existsSync(distLibEntry) ? fs.statSync(distLibEntry).mtimeMs : 0;
    const latestSourceMtime = Math.max(
      newestMtimeMs(path.join(repoRoot, 'src')),
      newestMtimeMs(path.join(repoRoot, 'scripts', 'radix-react19-compat.ts')),
      newestMtimeMs(path.join(repoRoot, 'vite.lib.config.ts')),
    );
    const isStale =
      !fs.existsSync(distLibEntry) ||
      !fs.existsSync(distLibCss) ||
      (!skipLibRebuild && latestSourceMtime > distLibMtime);
    if (isStale) {
      execFileSync(
        process.execPath,
        [path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'vite.lib.config.ts'],
        { cwd: repoRoot, stdio: 'inherit' },
      );
    }

    workDir = fs.mkdtempSync(path.join(tmpdir(), 'rosview-embed-prod-'));
    let mcapPath = customMcapPath;
    if (mcapPath) {
      if (!fs.existsSync(mcapPath)) {
        throw new Error(`ROSVIEW_EMBED_MCAP_PATH does not exist: ${mcapPath}`);
      }
    } else {
      mcapPath = path.join(workDir, 'stream-3cam.mcap');
      // Generate a multi-chunk compressed-image MCAP in tmpdir (never committed).
      execFileSync(
        process.execPath,
        [path.join(repoRoot, 'scripts', 'gen-test-mcap-stream-3cam.mjs'), mcapPath, '3', '64'],
        { cwd: repoRoot, stdio: 'ignore' },
      );
    }

    const srcDir = path.join(workDir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });

    fs.writeFileSync(
      path.join(srcDir, 'main.js'),
      `import React, { Activity, Component, createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@ioai/rosview/style.css';
import { RosViewer } from '@ioai/rosview';

window.__ROSVIEW_HOST_ERRORS__ = [];
window.__ROSVIEW_NODE_ENV__ = process.env.NODE_ENV;
window.__ROSVIEW_REACT_VERSION__ = React.version;
window.__ROSVIEW_HOST_TICKS__ = 0;

class HostErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    window.__ROSVIEW_HOST_ERRORS__.push({
      message: error?.message || String(error),
      stack: error?.stack || '',
      componentStack: info?.componentStack || '',
    });
  }
  render() {
    if (this.state.error) {
      return createElement('pre', { 'data-testid': 'host-error-boundary' }, String(this.state.error));
    }
    return this.props.children;
  }
}

function EmbeddedHost({ url, remountCount, activityCycles }) {
  const [targetTicks, setTargetTicks] = useState(0);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    window.__ROSVIEW_RUN_HOST_TICKS__ = (n) => {
      setTargetTicks((prev) => prev + n);
    };
  }, []);

  useEffect(() => {
    window.__ROSVIEW_HOST_TICKS__ = tick;
    const goal = remountCount > 0 ? remountCount : activityCycles > 0 ? activityCycles : targetTicks;
    if (tick < goal) {
      setTick((prev) => prev + 1);
    }
  }, [tick, targetTicks, remountCount, activityCycles]);

  if (remountCount > 0) {
    return createElement(
      'div',
      { 'data-host-tick': String(tick), style: { width: '100%', height: '100%' } },
      createElement(RosViewer, {
        key: tick,
        theme: 'dark',
        language: 'en',
        preferencePersistence: 'off',
        layoutPersistence: 'off',
        style: { width: '100%', height: '100%' },
        onFatalError: (err) => {
          window.__ROSVIEW_HOST_ERRORS__.push({
            message: 'onFatalError: ' + (err?.message || String(err)),
          });
        },
      }),
    );
  }

  if (activityCycles > 0) {
    const mode = tick % 2 === 0 ? 'visible' : 'hidden';
    return createElement(
      'div',
      { 'data-host-tick': String(tick), 'data-activity-mode': mode, style: { width: '100%', height: '100%' } },
      createElement(
        Activity,
        { mode },
        createElement(RosViewer, {
          url,
          theme: 'dark',
          language: 'en',
          preferencePersistence: 'off',
          layoutPersistence: 'off',
          style: { width: '100%', height: '100%' },
          onFatalError: (err) => {
            window.__ROSVIEW_HOST_ERRORS__.push({
              message: 'onFatalError: ' + (err?.message || String(err)),
            });
          },
        }),
      ),
    );
  }

  return createElement(
    'div',
    { 'data-host-tick': String(tick), style: { width: '100%', height: '100%' } },
    createElement(RosViewer, {
      url,
      theme: 'dark',
      language: 'en',
      style: { width: '100%', height: '100%' },
      onFatalError: (err) => {
        window.__ROSVIEW_HOST_ERRORS__.push({
          message: 'onFatalError: ' + (err?.message || String(err)),
        });
      },
    }),
  );
}

const params = new URLSearchParams(window.location.search);
const url = params.get('url');
const remountCount = Number(params.get('remounts') || '0');
const activityCycles = Number(params.get('activityCycles') || '0');
const root = createRoot(document.getElementById('host-mount'));
root.render(
  createElement(HostErrorBoundary, null, createElement(EmbeddedHost, { url, remountCount, activityCycles })),
);
`,
    );

    const hostDistDir = path.join(workDir, 'dist');
    const reactEntry = path.join(reactModulesDir, 'react', 'index.js');
    const reactJsxEntry = path.join(reactModulesDir, 'react', 'jsx-runtime.js');
    const reactDomEntry = path.join(reactModulesDir, 'react-dom', 'index.js');
    const reactDomClientEntry = path.join(reactModulesDir, 'react-dom', 'client.js');

    if (embedBundler === 'webpack') {
      const webpackConfigPath = path.join(workDir, 'webpack.config.cjs');
      fs.writeFileSync(
        webpackConfigPath,
        `const path = require('path');
module.exports = {
  mode: 'production',
  entry: ${JSON.stringify(path.join(srcDir, 'main.js'))},
  output: {
    path: ${JSON.stringify(hostDistDir)},
    filename: 'bundle.js',
    publicPath: '/',
    clean: true,
  },
  experiments: {
    asyncWebAssembly: true,
  },
  resolve: {
    alias: {
      '@ioai/rosview/style.css': ${JSON.stringify(distLibCss)},
      '@ioai/rosview$': ${JSON.stringify(distLibEntry)},
      'react/jsx-runtime$': ${JSON.stringify(reactJsxEntry)},
      'react-dom/client$': ${JSON.stringify(reactDomClientEntry)},
      'react-dom$': ${JSON.stringify(reactDomEntry)},
      'react$': ${JSON.stringify(reactEntry)},
      'three': ${JSON.stringify(path.join(repoRoot, 'node_modules', 'three'))},
    },
  },
  resolveLoader: {
    modules: [${JSON.stringify(webpackModulesDir)}, 'node_modules'],
  },
  module: {
    rules: [
      {
        test: /\\.css$/i,
        use: ['style-loader', 'css-loader'],
      },
    ],
  },
  performance: { hints: false },
};
`,
      );

      execFileSync(
        process.execPath,
        [path.join(webpackModulesDir, 'webpack-cli', 'bin', 'cli.js'), '--config', webpackConfigPath],
        {
          cwd: workDir,
          env: { ...process.env, NODE_ENV: 'production' },
          stdio: 'pipe',
        },
      );

      fs.writeFileSync(
        path.join(hostDistDir, 'index.html'),
        `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>RosView Embedded Webpack Prod Host</title>
  </head>
  <body style="margin:0;height:100vh;overflow:hidden;">
    <div id="host-mount" style="width:100vw;height:100vh;"></div>
    <script src="/bundle.js"></script>
  </body>
</html>
`,
      );
    } else {
      fs.writeFileSync(
        path.join(workDir, 'index.html'),
        `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>RosView Embedded Prod Host</title>
  </head>
  <body style="margin:0;height:100vh;overflow:hidden;">
    <div id="host-mount" style="width:100vw;height:100vh;"></div>
    <script type="module" src="/src/main.js"></script>
  </body>
</html>
`,
      );

      const viteConfigPath = path.join(workDir, 'vite.config.mjs');
      fs.writeFileSync(
        viteConfigPath,
        `import { defineConfig } from ${JSON.stringify(path.join(repoRoot, 'node_modules/vite/dist/node/index.js'))};

export default defineConfig({
  root: ${JSON.stringify(workDir)},
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  resolve: {
    alias: [
      { find: '@ioai/rosview/style.css', replacement: ${JSON.stringify(distLibCss)} },
      { find: '@ioai/rosview', replacement: ${JSON.stringify(distLibEntry)} },
      { find: 'react/jsx-runtime', replacement: ${JSON.stringify(reactJsxEntry)} },
      { find: 'react-dom/client', replacement: ${JSON.stringify(reactDomClientEntry)} },
      { find: 'react-dom', replacement: ${JSON.stringify(reactDomEntry)} },
      { find: 'react', replacement: ${JSON.stringify(reactEntry)} },
      { find: 'three', replacement: ${JSON.stringify(path.join(repoRoot, 'node_modules/three'))} },
    ],
  },
  build: {
    outDir: 'dist',
    minify: true,
    sourcemap: false,
    target: 'esnext',
  },
});
`,
      );

      execFileSync(
        process.execPath,
        [path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', viteConfigPath],
        {
          cwd: workDir,
          env: { ...process.env, NODE_ENV: 'production' },
          stdio: 'pipe',
        },
      );
    }

    const hostJsBundle = collectJsFiles(hostDistDir)
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    // Confirm the host bundle really includes React's minified production runtime.
    expect(hostJsBundle).toContain('react.dev/errors/');
    expect(hostJsBundle).not.toContain('react-dom-client.development');

    const mcapSize = fs.statSync(mcapPath).size;
    await new Promise<void>((resolve) => {
      server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (reqUrl.pathname === '/recording.mcap') {
          const baseHeaders = {
            'Content-Type': 'application/octet-stream',
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*',
            'Cross-Origin-Resource-Policy': 'same-origin',
          };
          if (req.method === 'HEAD') {
            res.writeHead(200, { ...baseHeaders, 'Content-Length': String(mcapSize) });
            res.end();
            return;
          }
          const rangeHeader = req.headers.range;
          if (rangeHeader) {
            const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
            if (!match) {
              res.writeHead(416, { 'Content-Range': `bytes */${mcapSize}` });
              res.end();
              return;
            }
            const start = Number(match[1]);
            const end = match[2] ? Math.min(Number(match[2]), mcapSize - 1) : mcapSize - 1;
            range206Count += 1;
            res.writeHead(206, {
              ...baseHeaders,
              'Content-Range': `bytes ${start}-${end}/${mcapSize}`,
              'Content-Length': String(end - start + 1),
            });
            fs.createReadStream(mcapPath, { start, end }).pipe(res);
            return;
          }
          res.writeHead(200, { ...baseHeaders, 'Content-Length': String(mcapSize) });
          fs.createReadStream(mcapPath).pipe(res);
          return;
        }

        const rel = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
        const full = path.resolve(hostDistDir, `.${rel}`);
        if (
          (full !== hostDistDir && !full.startsWith(`${hostDistDir}${path.sep}`)) ||
          !fs.existsSync(full) ||
          fs.statSync(full).isDirectory()
        ) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(full);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'credentialless',
        });
        fs.createReadStream(full).pipe(res);
      });
      server.listen(0, '127.0.0.1', () => {
        const address = server!.address();
        if (address && typeof address === 'object') {
          baseUrl = `http://127.0.0.1:${address.port}`;
        }
        resolve();
      });
    });
  });

  test.afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (workDir) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  });

  test('mounts dist-lib/rosview.es.js via createRoot+createElement in NODE_ENV=production without React #185', async ({
    page,
  }) => {
    range206Count = 0;
    const diagnostics = attachBrowserDiagnostics(page);
    const recordingUrl = `${baseUrl}/recording.mcap`;
    await page.goto(`${baseUrl}/?url=${encodeURIComponent(recordingUrl)}`, {
      waitUntil: 'domcontentloaded',
    });

    await expect(page.getByRole('button', { name: 'Play playback' })).toBeVisible({ timeout: 45_000 });
    if (!customMcapPath) {
      await expect(page.getByTestId('image-panel-status').first()).toHaveText(/^\d+x\d+/, { timeout: 30_000 });
    }
    await expect.poll(() => range206Count, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect(page.locator('aside').getByRole('button', { name: /Topic actions/i }).first()).toBeVisible({
      timeout: 45_000,
    });

    const runtimeMeta = await page.evaluate(() => ({
      nodeEnv: (window as unknown as { __ROSVIEW_NODE_ENV__?: string }).__ROSVIEW_NODE_ENV__,
      reactVersion: (window as unknown as { __ROSVIEW_REACT_VERSION__?: string }).__ROSVIEW_REACT_VERSION__,
    }));
    expect(runtimeMeta.nodeEnv).toBe('production');
    if (expectedReactPrefix) {
      expect(runtimeMeta.reactVersion).toMatch(
        new RegExp(`^${expectedReactPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      );
    }

    // Start playback so PlaybackBar + panels continuously update while menus are exercised.
    await page.getByRole('button', { name: 'Play playback' }).click();
    await expect(page.getByRole('button', { name: 'Pause playback' })).toBeVisible();

    // Drive 65 effect-chained host re-renders (> React's 50 nested update threshold).
    await page.evaluate(() => {
      (window as unknown as { __ROSVIEW_RUN_HOST_TICKS__: (n: number) => void }).__ROSVIEW_RUN_HOST_TICKS__(65);
    });
    await expect(page.locator('[data-host-tick="65"]')).toBeAttached({ timeout: 15_000 });

    // Exercise PlaybackBar Menubar triggers while playing and verify PopperContent anchoring.
    await page.getByTestId('playback-speed-trigger').click();
    await expect(page.getByRole('menuitem', { name: '2x' })).toBeVisible();
    const popperTransform = await page
      .locator('[data-radix-popper-content-wrapper]')
      .first()
      .evaluate((el) => (el as HTMLElement).style.transform);
    expect(popperTransform).toMatch(/translate\(/);
    expect(popperTransform).not.toContain('-200%');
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

    await page.waitForTimeout(playbackHoldMs);

    const hostErrors = await page.evaluate(
      () => (window as unknown as { __ROSVIEW_HOST_ERRORS__?: unknown[] }).__ROSVIEW_HOST_ERRORS__ ?? [],
    );
    expect(hostErrors).toEqual([]);
    await expect(page.getByTestId('host-error-boundary')).toHaveCount(0);
    expect(diagnostics.pageErrors).toEqual([]);
    if (!customMcapPath) {
      expect(diagnostics.consoleErrors).toEqual([]);
    }
  });

  test('effect-chained <RosViewer> remounts (>50) in NODE_ENV=production do not trigger React #185', async ({
    page,
  }) => {
    const diagnostics = attachBrowserDiagnostics(page);
    await page.goto(`${baseUrl}/?remounts=60`, { waitUntil: 'domcontentloaded' });

    // Unpatched dist-lib throws React #185 inside PopperAnchor/RovingFocusGroupItem
    // (and RosViewProvider's ref) on commit #51; patched dist-lib must finish all 60.
    await page.waitForFunction(
      () =>
        Boolean(
          document.querySelector('[data-host-tick="60"], [data-testid="host-error-boundary"]'),
        ),
      undefined,
      { timeout: 30_000 },
    );

    const hostErrors = await page.evaluate(
      () => (window as unknown as { __ROSVIEW_HOST_ERRORS__?: unknown[] }).__ROSVIEW_HOST_ERRORS__ ?? [],
    );
    expect(hostErrors).toEqual([]);
    await expect(page.getByTestId('host-error-boundary')).toHaveCount(0);
    await expect(page.locator('[data-host-tick="60"]')).toBeAttached();
    expect(diagnostics.pageErrors).toEqual([]);
    expect(diagnostics.consoleErrors).toEqual([]);
  });

  test('React 19.2+ <Activity> hide/show cycles (>50) wrapping <RosViewer> stay stable in NODE_ENV=production', async ({
    page,
  }) => {
    const diagnostics = attachBrowserDiagnostics(page);
    const recordingUrl = `${baseUrl}/recording.mcap`;
    await page.goto(`${baseUrl}/?url=${encodeURIComponent(recordingUrl)}&activityCycles=60`, {
      waitUntil: 'domcontentloaded',
    });

    await page.waitForFunction(
      () =>
        Boolean(
          document.querySelector(
            '[data-host-tick="60"][data-activity-mode="visible"], [data-testid="host-error-boundary"]',
          ),
        ),
      undefined,
      { timeout: 45_000 },
    );

    await expect(page.getByTestId('host-error-boundary')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Play playback' })).toBeVisible({ timeout: 45_000 });

    // Confirm menus still open and anchor cleanly after 60 <Activity> hide/show transitions.
    await page.getByTestId('playback-speed-trigger').click();
    await expect(page.getByRole('menuitem', { name: '2x' })).toBeVisible();
    await page.keyboard.press('Escape');

    const hostErrors = await page.evaluate(
      () => (window as unknown as { __ROSVIEW_HOST_ERRORS__?: unknown[] }).__ROSVIEW_HOST_ERRORS__ ?? [],
    );
    expect(hostErrors).toEqual([]);
    expect(diagnostics.pageErrors).toEqual([]);
    if (!customMcapPath) {
      expect(diagnostics.consoleErrors).toEqual([]);
    }
  });
});
