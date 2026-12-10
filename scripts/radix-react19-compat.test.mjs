import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  patchRadixCollapsible,
  patchRadixId,
  patchRadixPopper,
  patchRadixPresence,
  patchRadixRovingFocus,
  patchRadixUseSize,
  transformRadixModule,
} from './radix-react19-compat.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRadixDist(pkg) {
  const filePath = path.join(ROOT, 'node_modules', '@radix-ui', pkg, 'dist', 'index.mjs');
  return { filePath, code: fs.readFileSync(filePath, 'utf8') };
}

describe('radix-react19-compat plugin', () => {
  it('patches all six bundled Radix primitives and is idempotent on already-patched code', () => {
    const cases = [
      ['react-popper', patchRadixPopper, 'subscribeToAnchorChange'],
      ['react-id', patchRadixId, 'useIdModern'],
      ['react-presence', patchRadixPresence, 'PRESENCE_MACHINE'],
      ['react-roving-focus', patchRadixRovingFocus, 'syncTabIndex'],
      ['react-collapsible', patchRadixCollapsible, 'isPresentRef.current !== present'],
      ['react-use-size', patchRadixUseSize, 'sizeRef.current !== void 0'],
    ];

    for (const [pkg, patchFn, marker] of cases) {
      const { filePath, code } = readRadixDist(pkg);
      const patched = transformRadixModule(filePath, code);
      expect(patched, `${pkg} should be patched`).not.toBeNull();
      expect(patched).toContain(marker);
      // Query suffixes and Windows separators must also match.
      expect(transformRadixModule(`${filePath.replaceAll('/', '\\')}?v=123`, code)).toBe(patched);
      // Idempotent once upstream fix (or our patch) is already present.
      expect(patchFn(patched)).toBeNull();
      expect(transformRadixModule(filePath, patched)).toBeNull();
    }
  });

  it('ignores non-target modules', () => {
    expect(transformRadixModule('/app/src/shared/ui/menubar.tsx', 'export {}')).toBeNull();
    expect(
      transformRadixModule('/app/node_modules/@radix-ui/react-slot/dist/index.mjs', 'export {}'),
    ).toBeNull();
  });

  it('fails loudly when an unpatched target changes unexpectedly', () => {
    expect(() => patchRadixPopper('export const Popper = () => null;')).toThrow(/Failed to patch/);
    expect(() => patchRadixId('export const useId = () => "1";')).toThrow(/Failed to patch/);
    expect(() => patchRadixPresence('export const Presence = () => null;')).toThrow(/Failed to patch/);
    expect(() => patchRadixRovingFocus('export const RovingFocusGroup = () => null;')).toThrow(
      /Failed to patch/,
    );
    expect(() => patchRadixCollapsible('export const Collapsible = () => null;')).toThrow(
      /Failed to patch/,
    );
    expect(() => patchRadixUseSize('export const useSize = () => undefined;')).toThrow(
      /Failed to patch/,
    );
  });
});
