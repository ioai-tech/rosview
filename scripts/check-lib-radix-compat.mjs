/**
 * Post-build gate for dist-lib on 1.8.x: verifies Radix React 19 compat patches
 * from scripts/radix-react19-compat.ts survived bundling/minification.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist-lib');

function walk(dir, files = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full, files);
    } else if (ent.name.endsWith('.js')) {
      files.push(full);
    }
  }
  return files;
}

if (!fs.existsSync(DIST)) {
  console.error('check-lib-radix-compat: dist-lib/ is missing; run build:lib first');
  process.exit(1);
}

const jsChunks = walk(DIST).map((file) => ({
  rel: path.relative(ROOT, file),
  content: fs.readFileSync(file, 'utf8'),
}));

function findNamedBodies(name, opts = {}) {
  const { startToken, maxLookback = 4000 } = opts;
  const re = new RegExp(`,\\s*"${name}"\\)`, 'g');
  const matches = [];
  for (const { rel, content } of jsChunks) {
    for (const match of content.matchAll(re)) {
      const end = match.index + match[0].length;
      let start = Math.max(0, match.index - maxLookback);
      if (startToken) {
        const tokenIdx = content.lastIndexOf(startToken, match.index);
        if (tokenIdx >= start) start = tokenIdx;
      }
      matches.push({ rel, body: content.slice(start, end) });
    }
  }
  return matches;
}

const errors = [];

const poppers = findNamedBodies('Popper', { startToken: '__scopePopper', maxLookback: 1200 });
if (
  poppers.length === 0 ||
  poppers.some((m) => !m.body.includes('subscribeToAnchorChange') || !m.body.includes('anchorRef'))
) {
  errors.push('missing patched @radix-ui/react-popper Popper in dist-lib/**/*.js');
}

const popperContents = findNamedBodies('PopperContent', { startToken: 'forwardRef(', maxLookback: 8000 });
if (
  popperContents.length === 0 ||
  popperContents.some((m) => !m.body.includes('subscribeToAnchorChange'))
) {
  errors.push('missing patched @radix-ui/react-popper PopperContent in dist-lib/**/*.js');
}

const useIdModerns = findNamedBodies('useIdModern', { startToken: 'function ', maxLookback: 400 });
if (useIdModerns.length === 0) {
  errors.push('missing patched @radix-ui/react-id useIdModern in dist-lib/**/*.js');
}

const useStateMachines = findNamedBodies('useStateMachine', { startToken: 'function ', maxLookback: 600 });
if (
  useStateMachines.length === 0 ||
  useStateMachines.some(
    (m) => m.body.includes('useReducer') || !m.body.includes('useState') || !m.body.includes('useRef'),
  )
) {
  errors.push('missing patched @radix-ui/react-presence useStateMachine in dist-lib/**/*.js');
}

const usePresences = findNamedBodies('usePresence', { startToken: 'function ', maxLookback: 3000 });
if (
  usePresences.length === 0 ||
  usePresences.some((m) => /\buseState\b/.test(m.body) || !m.body.includes('addEventListener("animationend"'))
) {
  errors.push('missing patched @radix-ui/react-presence usePresence in dist-lib/**/*.js');
}

const rovingFocusImpls = findNamedBodies('RovingFocusGroupImpl', { startToken: 'forwardRef(', maxLookback: 4000 });
if (
  rovingFocusImpls.length === 0 ||
  rovingFocusImpls.some(
    (m) => m.body.includes('useState(0)') || !/\.current\s*\+=\s*1/.test(m.body) || !m.body.includes('Math.max(0,'),
  )
) {
  errors.push('missing patched @radix-ui/react-roving-focus RovingFocusGroupImpl in dist-lib/**/*.js');
}

const useSizes = findNamedBodies('useSize', { startToken: 'function ', maxLookback: 1500 });
if (
  useSizes.length === 0 ||
  useSizes.some((m) => !m.body.includes('useRef(') || !/\.current\s*!==\s*void 0/.test(m.body))
) {
  errors.push('missing patched @radix-ui/react-use-size useSize in dist-lib/**/*.js');
}

if (errors.length > 0) {
  console.error('check-lib-radix-compat: failed');
  for (const err of errors) console.error(`  ${err}`);
  process.exit(1);
}

console.log(`check-lib-radix-compat: ok (${jsChunks.length} js chunks)`);
