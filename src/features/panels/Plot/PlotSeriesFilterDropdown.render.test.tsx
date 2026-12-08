/**
 * @vitest-environment happy-dom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRosViewMessages } from '@/shared/intl/loadRosViewMessages';
import { defaultPlotConfig, type PlotConfig } from './defaults';
import { clearPlotLegendEntries, setPlotLegendEntries } from './plotPanelRuntimeStore';
import { filterPlotSeriesEntries, PlotSeriesFilterDropdown } from './PlotSeriesFilterDropdown';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PANEL = 'series-filter-render-test';

describe('PlotSeriesFilterDropdown', () => {
  let rootHost: HTMLDivElement;
  let container: HTMLDivElement;
  let root: Root;
  let config: PlotConfig;

  beforeEach(() => {
    rootHost = document.createElement('div');
    rootHost.id = 'rosview-root';
    container = document.createElement('div');
    rootHost.appendChild(container);
    document.body.appendChild(rootHost);
    root = createRoot(container);
    config = defaultPlotConfig();
    setPlotLegendEntries(PANEL, [
      { key: 'a', label: 'shoulder_pan', color: '#3b82f6' },
      { key: 'b', label: 'elbow_flex', color: '#ef4444' },
      { key: 'c', label: 'wrist_roll', color: '#22c55e' },
    ]);
  });

  afterEach(() => {
    act(() => root.unmount());
    clearPlotLegendEntries(PANEL);
    rootHost.remove();
  });

  it('filters entries case-insensitively', () => {
    const entries = [
      { key: 'a', label: 'shoulder_pan', color: '#111' },
      { key: 'b', label: 'elbow_flex', color: '#222' },
    ];
    expect(filterPlotSeriesEntries(entries, 'ELBOW').map((e) => e.key)).toEqual(['b']);
    expect(filterPlotSeriesEntries(entries, '')).toEqual(entries);
  });

  it('renders trigger summary in header and toggles/isolates curves inside popover', () => {
    const onHighlight = vi.fn();
    const render = () => {
      act(() => {
        root.render(
          <IntlProvider locale="en" messages={getRosViewMessages('en')}>
            <PlotSeriesFilterDropdown
              panelId={PANEL}
              config={config}
              setConfig={(next) => {
                config = typeof next === 'function' ? next(config) : next;
              }}
              onHighlightKey={onHighlight}
            />
          </IntlProvider>,
        );
      });
    };

    render();
    const trigger = rootHost.querySelector('[data-testid="plot-series-filter-trigger"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain('All');

    act(() => trigger.click());
    const items = rootHost.querySelectorAll('[data-testid="plot-series-filter-item"]');
    expect(items).toHaveLength(3);

    // Toggle first curve off
    const firstCheckbox = items[0].querySelector('[role="checkbox"]') as HTMLButtonElement;
    act(() => firstCheckbox.click());
    expect(config.hiddenLegendKeys).toEqual(['a']);

    render();
    expect(trigger.textContent).toContain('2/3');
  });
});
