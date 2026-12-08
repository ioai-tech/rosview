/**
 * Resolve CSS design tokens on `#rosview-root` into canvas-safe `rgb()` / `rgba()`
 * colors for uPlot / 2D canvas drawing. Never passes raw `oklch()` or unresolved
 * `var()` strings directly to canvas APIs.
 */

const SENTINEL = 'rgb(1, 2, 3)';

let probeWrap: HTMLElement | null = null;
let probeEl: HTMLElement | null = null;
let measureCanvas: HTMLCanvasElement | null = null;
let measureCtx: CanvasRenderingContext2D | null = null;

export function getRosViewRoot(hint?: HTMLElement | null): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const scoped = hint?.closest?.('#rosview-root') as HTMLElement | null;
  if (scoped) return scoped;
  return document.getElementById('rosview-root');
}

function getProbePair(): { wrap: HTMLElement; probe: HTMLElement } | null {
  if (typeof document === 'undefined') return null;
  if (probeWrap?.isConnected && probeEl?.isConnected) {
    return { wrap: probeWrap, probe: probeEl };
  }
  probeWrap = document.createElement('span');
  probeWrap.setAttribute('data-rosview-color-probe-wrap', '');
  probeWrap.style.cssText =
    'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none;visibility:hidden';
  probeEl = document.createElement('span');
  probeEl.setAttribute('data-rosview-color-probe', '');
  probeWrap.appendChild(probeEl);
  document.documentElement.appendChild(probeWrap);
  return { wrap: probeWrap, probe: probeEl };
}

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (measureCtx) return measureCtx;
  try {
    measureCanvas = document.createElement('canvas');
    measureCanvas.width = 1;
    measureCanvas.height = 1;
    measureCtx = measureCanvas.getContext('2d', { willReadFrequently: true });
    return measureCtx;
  } catch {
    return null;
  }
}

/** Convert any paint-able CSS color (including oklch / color-mix) to rgb()/rgba() via pixel readback. */
function canvasColorToRgb(colorValue: string, fallback: string): string {
  const ctx = getMeasureContext();
  if (!ctx) {
    // Headless / happy-dom fallback where 2D canvas is unavailable: accept rgb/hsl/hex directly.
    return /^(rgb|hsl|#)/i.test(colorValue) ? colorValue : fallback;
  }
  try {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#000000';
    ctx.fillStyle = colorValue;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (a === 0) return fallback;
    if (a === 255) return `rgb(${r}, ${g}, ${b})`;
    return `rgba(${r}, ${g}, ${b}, ${+(a / 255).toFixed(3)})`;
  } catch {
    return fallback;
  }
}

/** Resolve a CSS color expression in the scope of `root` to a canvas-safe rgb()/rgba() string. */
export function resolveCssColorToRgb(
  colorValue: string,
  root: HTMLElement | null,
  fallback: string,
): string {
  const trimmed = colorValue.trim();
  if (!trimmed) return fallback;
  const pair = getProbePair();
  if (!pair) return fallback;
  const { wrap, probe } = pair;

  const parent = root && root.isConnected ? root : document.documentElement;
  if (wrap.parentElement !== parent) {
    parent.appendChild(wrap);
  }

  wrap.style.color = SENTINEL;
  probe.style.color = trimmed;
  const computed = getComputedStyle(probe).color.trim();
  probe.style.color = '';
  wrap.style.color = '';

  if (
    !computed ||
    computed === SENTINEL ||
    computed === 'rgba(0, 0, 0, 0)' ||
    computed === 'transparent'
  ) {
    return fallback;
  }

  return canvasColorToRgb(computed, fallback);
}

/** Read a CSS custom property from `root` (defaulting to `#rosview-root`) as a canvas-safe color. */
export function getRosViewCssVarColor(
  root: HTMLElement | null,
  varName: string,
  fallback: string,
): string {
  const el = root ?? getRosViewRoot() ?? (typeof document !== 'undefined' ? document.documentElement : null);
  if (!el) return fallback;

  const specified = getComputedStyle(el).getPropertyValue(varName).trim();
  if (!specified) return fallback;

  return resolveCssColorToRgb(specified, el, fallback);
}

export function getRosViewAxisColors(
  root: HTMLElement | null,
  dark = false,
): {
  axisStroke: string;
  gridStroke: string;
  tickStroke: string;
} {
  return {
    axisStroke: getRosViewCssVarColor(root, '--muted-foreground', dark ? '#a1a1aa' : '#71717a'),
    gridStroke: getRosViewCssVarColor(
      root,
      '--border',
      dark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.08)',
    ),
    tickStroke: getRosViewCssVarColor(
      root,
      '--border',
      dark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.1)',
    ),
  };
}
