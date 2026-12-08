import React, { useMemo, useState } from 'react';
import { Settings2, SlidersHorizontal } from 'lucide-react';
import { useIntl } from 'react-intl';
import type { TimestampMode } from '@/core/analysis/timeSeries';
import type { Player } from '@/core/types/player';
import type { Time } from '@/core/types/ros';
import { Button } from '@/shared/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/shared/ui/popover';
import { usePanelActions } from '../framework';
import {
  PLOT_LINE_STYLES,
  type PlotConfig,
  type PlotLineStyle,
  type PlotXAxisMode,
} from './defaults';
import { exportPlotCsvFromConfig } from './exportCsv';
import { isArrayLikePlotPath } from './messagePath';
import { updateSeriesInConfig } from './plotConfigActions';
import { PlotCsvExportButton } from './PlotCsvExportButton';

const LINE_SIZE_PRESETS = [1, 1.5, 2, 3] as const;

export interface PlotHeaderSettingsPopoverProps {
  panelId: string;
  player: Player;
  config: PlotConfig;
  setConfig: (next: PlotConfig | ((prev: PlotConfig) => PlotConfig)) => void;
  startTime?: Time;
  endTime?: Time;
  randomAccessByTopic?: boolean;
}

/**
 * Compact header popover giving direct access to key Plot settings (line style/width,
 * X-axis mode, timestamp source, Sync X, CSV export, and jump to full panel settings)
 * right beside the Topic selector and Series filter.
 */
export const PlotHeaderSettingsPopover: React.FC<PlotHeaderSettingsPopoverProps> = ({
  panelId,
  player,
  config,
  setConfig,
  startTime,
  endTime,
  randomAccessByTopic,
}) => {
  const { formatMessage } = useIntl();
  const [open, setOpen] = useState(false);
  const actions = usePanelActions(panelId);
  const primary = config.series[0];

  const xAxisOptions = useMemo(() => {
    const pathLooksArray = isArrayLikePlotPath(primary?.path ?? '');
    const hasXPath = (primary?.xAxisPath ?? '').trim().length > 0;
    return [
      {
        value: 'timestamp' as const,
        label: formatMessage({ id: 'panels.plot.settings.enum.xAxis.timestamp' }),
        disabled: false,
      },
      {
        value: 'index' as const,
        label: formatMessage({ id: 'panels.plot.settings.enum.xAxis.index' }),
        disabled: !pathLooksArray,
      },
      {
        value: 'custom' as const,
        label: formatMessage({ id: 'panels.plot.settings.enum.xAxis.custom' }),
        disabled: !pathLooksArray || !hasXPath,
      },
      {
        value: 'currentCustom' as const,
        label: formatMessage({ id: 'panels.plot.settings.enum.xAxis.currentCustom' }),
        disabled: !pathLooksArray || !hasXPath,
      },
    ];
  }, [formatMessage, primary?.path, primary?.xAxisPath]);

  const timestampOptions = useMemo(
    () => [
      { value: 'headerStamp' as const, label: formatMessage({ id: 'panels.plot.settings.enum.timestamp.headerStamp' }) },
      { value: 'receiveTime' as const, label: formatMessage({ id: 'panels.plot.settings.enum.timestamp.receiveTime' }) },
      { value: 'publishTime' as const, label: formatMessage({ id: 'panels.plot.settings.enum.timestamp.publishTime' }) },
    ],
    [formatMessage],
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="plot-header-settings-trigger"
          aria-label={formatMessage({ id: 'panels.plot.toolbar.chartSettings' })}
          title={formatMessage({ id: 'panels.plot.toolbar.chartSettings' })}
          className="h-6 w-6 shrink-0 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={4}
        collisionPadding={8}
        className="w-64 space-y-2.5 p-3 text-xs"
        data-testid="plot-header-settings-popover"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border pb-1.5">
          <span className="font-medium text-foreground">
            {formatMessage({ id: 'panels.plot.toolbar.chartSettings' })}
          </span>
          {actions?.hasSettings ? (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                actions.openSettingsSidebar();
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Settings2 className="h-3 w-3" aria-hidden />
              {formatMessage({ id: 'panels.plot.toolbar.moreSettings' })}
            </button>
          ) : null}
        </div>

        {primary ? (
          <>
            <div className="space-y-1">
              <div className="text-[11px] text-muted-foreground">
                {formatMessage({ id: 'panels.plot.settings.field.lineStyle' })}
              </div>
              <div className="grid grid-cols-2 gap-1">
                {PLOT_LINE_STYLES.map((style: PlotLineStyle) => {
                  const active = primary.lineStyle === style;
                  return (
                    <button
                      key={style}
                      type="button"
                      onClick={() =>
                        setConfig((prev) => updateSeriesInConfig(prev, primary.id, { lineStyle: style }))
                      }
                      className={`rounded border px-2 py-1 text-[11px] transition-colors ${
                        active
                          ? 'border-primary/50 bg-primary/15 font-medium text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      {formatMessage({
                        id:
                          style === 'solid'
                            ? 'panels.plot.settings.enum.lineStyle.solid'
                            : 'panels.plot.settings.enum.lineStyle.dashed',
                      })}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-[11px] text-muted-foreground">
                {formatMessage({ id: 'panels.plot.settings.field.lineSize' })}
              </div>
              <div className="grid grid-cols-4 gap-1">
                {LINE_SIZE_PRESETS.map((size) => {
                  const active = primary.lineSize === size;
                  return (
                    <button
                      key={size}
                      type="button"
                      onClick={() =>
                        setConfig((prev) => updateSeriesInConfig(prev, primary.id, { lineSize: size }))
                      }
                      className={`rounded border px-1.5 py-1 font-mono text-[11px] tabular-nums transition-colors ${
                        active
                          ? 'border-primary/50 bg-primary/15 font-medium text-foreground'
                          : 'border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      {size}px
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1">
              <label className="block text-[11px] text-muted-foreground" htmlFor={`plot-ts-${panelId}`}>
                {formatMessage({ id: 'panels.plot.settings.field.timestampSource' })}
              </label>
              <select
                id={`plot-ts-${panelId}`}
                value={primary.timestampMode}
                onChange={(event) =>
                  setConfig((prev) =>
                    updateSeriesInConfig(prev, primary.id, {
                      timestampMode: event.target.value as TimestampMode,
                    }),
                  )
                }
                className="h-7 w-full rounded border border-input bg-background px-2 text-[11px] text-foreground focus:outline-hidden focus:ring-1 focus:ring-ring"
              >
                {timestampOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </>
        ) : null}

        <div className="space-y-1">
          <label className="block text-[11px] text-muted-foreground" htmlFor={`plot-xaxis-${panelId}`}>
            {formatMessage({ id: 'panels.plot.settings.field.xAxis' })}
          </label>
          <select
            id={`plot-xaxis-${panelId}`}
            value={config.xAxisMode}
            onChange={(event) =>
              setConfig((prev) => ({ ...prev, xAxisMode: event.target.value as PlotXAxisMode }))
            }
            className="h-7 w-full rounded border border-input bg-background px-2 text-[11px] text-foreground focus:outline-hidden focus:ring-1 focus:ring-ring"
          >
            {xAxisOptions.map((opt) => (
              <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <label className="flex cursor-pointer items-center justify-between gap-2 pt-0.5">
          <span className="text-[11px] text-muted-foreground">
            {formatMessage({ id: 'panels.plot.settings.field.syncX' })}
          </span>
          <input
            type="checkbox"
            checked={config.syncX}
            onChange={(event) => setConfig((prev) => ({ ...prev, syncX: event.target.checked }))}
            className="h-3.5 w-3.5 accent-primary"
          />
        </label>

        <div className="border-t border-border pt-2">
          <PlotCsvExportButton
            disabled={!startTime || !endTime}
            run={async () => {
              if (!startTime || !endTime) return;
              await exportPlotCsvFromConfig({
                player,
                config,
                startTime,
                endTime,
                forceDownsample: randomAccessByTopic === false,
              });
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
};
