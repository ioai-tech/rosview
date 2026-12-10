/**
 * Post-build gate for dist-lib: 3D must stay on host `three`, never R3F.
 *
 * Usage: node scripts/check-lib-externals.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist-lib');

const FORBIDDEN = ['@react-three', 'react-reconciler', 'three-stdlib'];

/** ESM import of host `three` (package or subpath). */
const THREE_EXTERNAL_RE = /(?:from|import)\s+['"]three(?:\/[^'"]*)?['"]/g;
/** ESM import of host `react` (package or subpath). */
const REACT_EXTERNAL_RE = /(?:from|import)\s+['"]react(?:\/[^'"]*)?['"]/g;
/** ESM import of host `react-dom` (package or subpath). */
const REACT_DOM_EXTERNAL_RE = /(?:from|import)\s+['"]react-dom(?:\/[^'"]*)?['"]/g;

/**
 * @param {string} dir
 * @param {string[]} files
 */
function walk(dir, files = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full, files);
      continue;
    }
    if (ent.name.endsWith('.js') || ent.name.endsWith('.d.ts')) files.push(full);
  }
  return files;
}

if (!fs.existsSync(DIST)) {
  console.error('check-lib-externals: dist-lib/ is missing; run the library build first');
  process.exit(1);
}

const files = walk(DIST);
if (files.length === 0) {
  console.error('check-lib-externals: dist-lib/ has no .js or .d.ts files');
  process.exit(1);
}

const errors = [];
const threeExternalFiles = [];
const reactExternalFiles = [];
const reactDomExternalFiles = [];
/** @type {Array<{ rel: string; content: string }>} */
const jsChunks = [];

for (const file of files) {
  const rel = path.relative(ROOT, file);
  const content = fs.readFileSync(file, 'utf8');
  for (const needle of FORBIDDEN) {
    if (content.includes(needle)) {
      errors.push(`${rel}: forbidden "${needle}"`);
    }
  }
  if (file.endsWith('.js')) {
    jsChunks.push({ rel, content });
    THREE_EXTERNAL_RE.lastIndex = 0;
    if (THREE_EXTERNAL_RE.test(content)) threeExternalFiles.push(rel);
    REACT_EXTERNAL_RE.lastIndex = 0;
    if (REACT_EXTERNAL_RE.test(content)) reactExternalFiles.push(rel);
    REACT_DOM_EXTERNAL_RE.lastIndex = 0;
    if (REACT_DOM_EXTERNAL_RE.test(content)) reactDomExternalFiles.push(rel);
  }
}

/**
 * Locate all `__name(..., "<name>")` tagged function/component bodies across built JS chunks.
 * @param {string} name
 * @param {{ startToken?: string; maxLookback?: number }} [opts]
 */
function findNamedBodies(name, opts = {}) {
  const { startToken, maxLookback = 4000 } = opts;
  const re = new RegExp(`,\\s*"${name}"\\)`, 'g');
  /** @type {Array<{ rel: string; body: string }>} */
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

if (threeExternalFiles.length === 0) {
  errors.push(
    'no external `three` imports found in dist-lib/**/*.js (from "three" / from \'three\' / from "three/…"); three appears inlined',
  );
}
if (reactExternalFiles.length === 0) {
  errors.push('no external `react` imports found in dist-lib/**/*.js; react appears inlined');
}
if (reactDomExternalFiles.length === 0) {
  errors.push('no external `react-dom` imports found in dist-lib/**/*.js; react-dom appears inlined');
}

// Verify all Radix React 19 compat patches from scripts/radix-react19-compat.ts
// survived bundling/minification across every chunk in dist-lib/**/*.js.
const poppers = findNamedBodies('Popper', { startToken: '__scopePopper', maxLookback: 1200 });
if (
  poppers.length === 0 ||
  poppers.some((m) => !m.body.includes('subscribeToAnchorChange') || !m.body.includes('anchorRef'))
) {
  errors.push(
    'missing patched @radix-ui/react-popper Popper (expected anchorRef + subscribeToAnchorChange in dist-lib/**/*.js)',
  );
}
const popperContents = findNamedBodies('PopperContent', { startToken: 'forwardRef(', maxLookback: 8000 });
if (
  popperContents.length === 0 ||
  popperContents.some((m) => !m.body.includes('subscribeToAnchorChange'))
) {
  errors.push(
    'missing patched @radix-ui/react-popper PopperContent (expected subscribeToAnchorChange in dist-lib/**/*.js)',
  );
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
  errors.push(
    'missing patched @radix-ui/react-presence useStateMachine (expected useState+useRef without useReducer in dist-lib/**/*.js)',
  );
}

const usePresences = findNamedBodies('usePresence', { startToken: 'function ', maxLookback: 3000 });
if (
  usePresences.length === 0 ||
  usePresences.some(
    (m) => /\buseState\b/.test(m.body) || !m.body.includes('addEventListener("animationend"'),
  )
) {
  errors.push(
    'missing patched @radix-ui/react-presence usePresence (expected ref-callback animationend listener without node useState in dist-lib/**/*.js)',
  );
}

const rovingFocusImpls = findNamedBodies('RovingFocusGroupImpl', { startToken: 'forwardRef(', maxLookback: 4000 });
if (
  rovingFocusImpls.length === 0 ||
  rovingFocusImpls.some(
    (m) =>
      m.body.includes('useState(0)') ||
      !/\.current\s*\+=\s*1/.test(m.body) ||
      !m.body.includes('Math.max(0,'),
  )
) {
  errors.push(
    'missing patched @radix-ui/react-roving-focus RovingFocusGroupImpl (expected ref-based focusableItemsCount without useState(0) in dist-lib/**/*.js)',
  );
}

const useSizes = findNamedBodies('useSize', { startToken: 'function ', maxLookback: 1500 });
if (
  useSizes.length === 0 ||
  useSizes.some((m) => !m.body.includes('useRef(') || !/\.current\s*!==\s*void 0/.test(m.body))
) {
  errors.push(
    'missing patched @radix-ui/react-use-size useSize (expected sizeRef clear guard in dist-lib/**/*.js)',
  );
}

// CollapsibleContentImpl is currently tree-shaken out of dist-lib (only Collapsible + CollapsibleTrigger are used).
// If CollapsibleContent is ever bundled, require the patched isPresentRef guard to be present.
const collapsibleContentImpls = findNamedBodies('CollapsibleContentImpl', {
  startToken: 'forwardRef(',
  maxLookback: 4000,
});
if (collapsibleContentImpls.some((m) => !/\.current\s*!==/.test(m.body))) {
  errors.push(
    'unpatched @radix-ui/react-collapsible CollapsibleContentImpl found in dist-lib/**/*.js (missing isPresentRef guard)',
  );
}

if (errors.length > 0) {
  console.error('check-lib-externals: failed');
  for (const err of errors) console.error(`  ${err}`);
  process.exit(1);
}

console.log(
  `check-lib-externals: ok (${files.length} files; three in ${threeExternalFiles.length}, react in ${reactExternalFiles.length}, react-dom in ${reactDomExternalFiles.length} js chunks)`,
);
