import React, { useMemo, useState } from 'react';
import { Check, ChevronDown, ListFilter, Search } from 'lucide-react';
import { useIntl } from 'react-intl';
import { Button } from '@/shared/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/shared/ui/popover';
import type { PlotConfig } from './defaults';
import {
  isPlotLegendVisible,
  setOnlyPlotLegendVisible,
  setPlotLegendGroupVisible,
  setPlotLegendVisible,
  visiblePlotLegendCount,
} from './plotLegendVisibility';
import { usePlotLegendEntries, type PlotLegendEntry } from './plotPanelRuntimeStore';

const SEARCH_THRESHOLD = 4;

export function filterPlotSeriesEntries(
  entries: readonly PlotLegendEntry[],
  query: string,
): PlotLegendEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter((entry) => entry.label.toLowerCase().includes(needle));
}

export interface PlotSeriesFilterDropdownProps {
  panelId: string;
  config: PlotConfig;
  setConfig: (next: PlotConfig | ((prev: PlotConfig) => PlotConfig)) => void;
  onHighlightKey?: (key: string | null) => void;
}

/**
 * Compact header series picker modeled after `@ioai/lerobot-studio`'s ChartJointFilterDropdown.
 * Replaces the space-consuming bottom legend so the chart canvas fills 100% of the panel body.
 */
export const PlotSeriesFilterDropdown: React.FC<PlotSeriesFilterDropdownProps> = ({
  panelId,
  config,
  setConfig,
  onHighlightKey,
}) => {
  const { formatMessage } = useIntl();
  const entries = usePlotLegendEntries(panelId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const hiddenKeys = config.hiddenLegendKeys;
  const allKeys = useMemo(() => entries.map((entry) => entry.key), [entries]);
  const visibleCount = visiblePlotLegendCount(entries, hiddenKeys);
  const filtered = useMemo(() => filterPlotSeriesEntries(entries, query), [entries, query]);

  if (entries.length <= 1) return null;

  const setHiddenKeys = (next: string[]) => {
    setConfig((prev) => ({ ...prev, hiddenLegendKeys: next }));
  };

  const toggleEntry = (entry: PlotLegendEntry) => {
    setHiddenKeys(
      setPlotLegendVisible(hiddenKeys, entry.key, !isPlotLegendVisible(hiddenKeys, entry.key)),
    );
  };

  const showOnly = (entry: PlotLegendEntry) => {
    setHiddenKeys(setOnlyPlotLegendVisible(hiddenKeys, allKeys, entry.key));
  };

  const summary =
    visibleCount === entries.length
      ? formatMessage({ id: 'panels.plot.toolbar.seriesAll' })
      : visibleCount === 0
        ? formatMessage({ id: 'panels.plot.toolbar.seriesNone' })
        : `${visibleCount}/${entries.length}`;

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      onHighlightKey?.(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="plot-series-filter-trigger"
          aria-label={formatMessage({ id: 'panels.plot.toolbar.seriesFilterAria' })}
          title={formatMessage(
            { id: 'panels.plot.legend.visibleCount' },
            { visible: visibleCount, total: entries.length },
          )}
          className="h-6 shrink-0 gap-1 px-1.5 text-xs font-normal text-foreground hover:bg-muted/60 @min-[260px]/plottoolbar:px-2"
        >
          <ListFilter className="h-3 w-3 shrink-0" aria-hidden />
          <span className="hidden max-w-[72px] truncate tabular-nums @min-[260px]/plottoolbar:inline">{summary}</span>
          <ChevronDown className="hidden h-3 w-3 shrink-0 opacity-60 @min-[260px]/plottoolbar:inline" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        collisionPadding={8}
        className="flex max-h-[min(360px,calc(100vh-16px))] w-72 flex-col overflow-hidden p-0"
        data-testid="plot-series-filter-popover"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        {entries.length > SEARCH_THRESHOLD && (
          <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={formatMessage({ id: 'panels.plot.legend.searchPlaceholder' })}
              aria-label={formatMessage({ id: 'panels.plot.legend.searchPlaceholder' })}
              className="h-5 min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-hidden"
            />
          </div>
        )}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/20 px-2 py-1">
          <span className="truncate text-[11px] font-medium text-muted-foreground tabular-nums">
            {formatMessage(
              { id: 'panels.plot.legend.visibleCount' },
              { visible: visibleCount, total: entries.length },
            )}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => setHiddenKeys(setPlotLegendGroupVisible(hiddenKeys, allKeys, true))}
            >
              {formatMessage({ id: 'panels.plot.legend.showAll' })}
            </button>
            <button
              type="button"
              className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => setHiddenKeys(setPlotLegendGroupVisible(hiddenKeys, allKeys, false))}
            >
              {formatMessage({ id: 'panels.plot.legend.hideAll' })}
            </button>
          </div>
        </div>
        <div
          className="min-h-0 max-h-[min(260px,40vh)] flex-1 overflow-y-auto p-1"
          onMouseLeave={() => onHighlightKey?.(null)}
        >
          {filtered.length === 0 ? (
            <div className="px-2 py-3 text-center text-[11px] text-muted-foreground">
              {formatMessage({ id: 'panels.plot.legend.noMatches' })}
            </div>
          ) : (
            filtered.map((entry) => {
              const visible = isPlotLegendVisible(hiddenKeys, entry.key);
              return (
                <div
                  key={entry.key}
                  data-testid="plot-series-filter-item"
                  onMouseEnter={() => onHighlightKey?.(entry.key)}
                  className={`group flex items-center gap-1.5 rounded-sm px-1.5 py-1 text-xs hover:bg-accent/70 ${
                    visible ? '' : 'opacity-60'
                  }`}
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={visible}
                    onClick={() => toggleEntry(entry)}
                    title={entry.label}
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    <span
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] border ${
                        visible
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-input bg-background'
                      }`}
                      aria-hidden
                    >
                      {visible ? <Check className="h-2.5 w-2.5" strokeWidth={3} /> : null}
                    </span>
                    <span
                      className="inline-block h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: entry.color }}
                      aria-hidden
                    />
                    <span
                      className="min-w-0 flex-1 truncate text-[11px] leading-tight text-foreground"
                      data-testid="plot-series-filter-label"
                    >
                      {entry.label}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => showOnly(entry)}
                    title={formatMessage({ id: 'panels.plot.legend.onlyThis' })}
                    className="shrink-0 rounded px-1 py-0.5 text-[10px] text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    {formatMessage({ id: 'panels.plot.legend.only' })}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
};
