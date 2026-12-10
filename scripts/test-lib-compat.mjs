/**
 * Run the embedded `dist-lib/rosview.es.js` production E2E suite against an
 * isolated React version (e.g. 19.2.x or 19.3.x) and host bundler (vite or
 * webpack 5) without mutating the repository's package.json or lockfile.
 *
 * Examples:
 *   node scripts/test-lib-compat.mjs --react 19.2.8 --bundler vite
 *   node scripts/test-lib-compat.mjs --react 19.3.1 --bundler vite
 *   node scripts/test-lib-compat.mjs --react 19.3.1 --bundler webpack
 *   node scripts/test-lib-compat.mjs --react 19.3.1 --bundler webpack \
 *     --mcap /path/to/recording.mcap --playback-ms 35000
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = {
    react: 'workspace',
    bundler: 'vite',
    mcap: '',
    playbackMs: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--react' && argv[i + 1]) {
      opts.react = argv[++i];
    } else if (arg === '--bundler' && argv[i + 1]) {
      opts.bundler = argv[++i].toLowerCase();
    } else if (arg === '--mcap' && argv[i + 1]) {
      opts.mcap = argv[++i];
    } else if (arg === '--playback-ms' && argv[i + 1]) {
      opts.playbackMs = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  if (!['vite', 'webpack'].includes(opts.bundler)) {
    throw new Error(`Unsupported --bundler "${opts.bundler}" (expected "vite" or "webpack")`);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';

let tempEnvDir = '';
try {
  const packagesToInstall = [];
  if (opts.react !== 'workspace') {
    packagesToInstall.push(`react@${opts.react}`, `react-dom@${opts.react}`);
  }
  if (opts.bundler === 'webpack') {
    packagesToInstall.push(
      'webpack@5.113.0',
      'webpack-cli@6.0.1',
      'css-loader@7.1.5',
      'style-loader@4.0.0',
    );
  }

  let reactDir = path.join(ROOT, 'node_modules');
  let webpackDir = reactDir;

  if (packagesToInstall.length > 0) {
    tempEnvDir = fs.mkdtempSync(path.join(tmpdir(), 'rosview-lib-compat-'));
    fs.writeFileSync(
      path.join(tempEnvDir, 'package.json'),
      JSON.stringify({ name: 'rosview-compat-harness', private: true }, null, 2),
    );
    console.log(`[test-lib-compat] Installing isolated harness packages: ${packagesToInstall.join(' ')}`);
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        execFileSync(
          npmBin,
          ['install', '--no-audit', '--no-fund', '--no-package-lock', ...packagesToInstall],
          { cwd: tempEnvDir, stdio: 'inherit' },
        );
        break;
      } catch (err) {
        if (attempt === maxAttempts) throw err;
        console.warn(`[test-lib-compat] npm install attempt ${attempt}/${maxAttempts} failed; retrying...`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 2000);
      }
    }
    const installedModules = path.join(tempEnvDir, 'node_modules');
    if (opts.react !== 'workspace') {
      reactDir = installedModules;
    }
    if (opts.bundler === 'webpack') {
      webpackDir = installedModules;
    }
  }

  const installedReactPkg = JSON.parse(
    fs.readFileSync(path.join(reactDir, 'react', 'package.json'), 'utf8'),
  );
  const installedReactDomPkg = JSON.parse(
    fs.readFileSync(path.join(reactDir, 'react-dom', 'package.json'), 'utf8'),
  );
  if (opts.react !== 'workspace') {
    const cleanRequested = opts.react.replace(/^[~^]/, '');
    if (
      installedReactPkg.version !== cleanRequested &&
      !installedReactPkg.version.startsWith(`${cleanRequested}.`)
    ) {
      throw new Error(
        `[test-lib-compat] Expected react@${opts.react} but resolved react@${installedReactPkg.version}`,
      );
    }
    if (installedReactDomPkg.version !== installedReactPkg.version) {
      throw new Error(
        `[test-lib-compat] Version mismatch: react@${installedReactPkg.version} vs react-dom@${installedReactDomPkg.version}`,
      );
    }
  }
  console.log(
    `[test-lib-compat] Running embedded production E2E: react=${installedReactPkg.version}, react-dom=${installedReactDomPkg.version}, bundler=${opts.bundler}`,
  );

  const env = {
    ...process.env,
    PW_TEST_HTML_REPORT_OPEN: 'never',
    ROSVIEW_PW_NO_WEBSERVER: '1',
    ROSVIEW_EMBED_BUNDLER: opts.bundler,
    ROSVIEW_EMBED_REACT_DIR: reactDir,
    ROSVIEW_EMBED_WEBPACK_DIR: webpackDir,
    ROSVIEW_EMBED_EXPECTED_REACT_PREFIX: installedReactPkg.version,
  };
  if (opts.mcap) {
    env.ROSVIEW_EMBED_MCAP_PATH = path.resolve(opts.mcap);
  }
  if (opts.playbackMs) {
    env.ROSVIEW_EMBED_PLAYBACK_MS = opts.playbackMs;
  }

  execFileSync(npxBin, ['playwright', 'test', 'tests/embed-lib-production.spec.ts'], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
  });
} finally {
  if (tempEnvDir) {
    fs.rmSync(tempEnvDir, { recursive: true, force: true });
  }
}
