/**
 * @vitest-environment happy-dom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messageBus } from '@/core/pipeline/messageBus';
import { useMessagePipelineStore } from '@/core/pipeline/store';
import type { Player, PlayerState } from '@/core/types/player';
import { createPlotSeries, defaultPlotConfig, type PlotConfig } from './defaults';
import { usePlotPanelData, type UsePlotPanelDataResult } from './usePlotPanelData';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const start = { sec: 0, nsec: 0 };
const end = { sec: 10, nsec: 0 };
const topics = ['/imu'];
const config = defaultPlotConfig();

function setProgress(progress: PlayerState['progress']): void {
  useMessagePipelineStore.getState().setPlayerState({
    presence: 'ready',
    progress,
    activeData: {
      topics: [{ name: '/imu', schemaName: 'sensor_msgs/msg/Imu' }] as never,
      datatypes: new Map() as never,
      publishersByTopic: new Map(),
      startTime: start,
      endTime: end,
      currentTime: start,
      isPlaying: false,
      isLooping: false,
      speed: 1,
      problems: [],
    },
  });
}

describe('usePlotPanelData after a failed read (m-3)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let result: UsePlotPanelDataResult | undefined;

  function Probe({ player }: { player: Player }) {
    result = usePlotPanelData({ player, config, activeTopics: topics, hasPlotPaths: true, startTime: start, endTime: end });
    return null;
  }

  /** Until the read that is running has ended. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (result && !result.loading) return;
    }
    throw new Error('the plot read did not end');
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    result = undefined;
    setProgress({});
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('reads its window again when the user retries, without a seek', async () => {
    let failing = true;
    const getMessagesInTimeRange = vi.fn(async () => {
      if (failing) throw new TypeError('Failed to fetch');
      return [];
    });
    const player = { getMessagesInTimeRange } as unknown as Player;
    await act(async () => root.render(<Probe player={player} />));
    await settle();
    expect(result?.error).toBe('Failed to fetch');
    expect(result?.errorKind).toBe('network');
    const callsAfterFailure = getMessagesInTimeRange.mock.calls.length;

    failing = false;
    await act(async () => setProgress({ retryCount: 1 }));
    await settle();
    // Before the fix the Plot stayed on "Failed to fetch" until the playhead moved.
    expect(getMessagesInTimeRange.mock.calls.length).toBeGreaterThan(callsAfterFailure);
    expect(result?.error).toBeNull();
    expect(result?.loading).toBe(false);
  });

  it('a plot whose read succeeded does not read again on a retry', async () => {
    const getMessagesInTimeRange = vi.fn(async () => []);
    const player = { getMessagesInTimeRange } as unknown as Player;
    await act(async () => root.render(<Probe player={player} />));
    await settle();
    const calls = getMessagesInTimeRange.mock.calls.length;
    expect(result?.error).toBeNull();

    await act(async () => setProgress({ retryCount: 1 }));
    await settle();
    expect(getMessagesInTimeRange.mock.calls.length).toBe(calls);
  });

  it('reads the full recording range with spread focus instead of clamping to a ±30s window', async () => {
    const longEnd = { sec: 180, nsec: 0 };
    const currentTime = { sec: 45, nsec: 0 };
    const getReadBoundaries = vi.fn(async () => [
      { sec: 0, nsec: 0 },
      { sec: 60, nsec: 0 },
      { sec: 120, nsec: 0 },
    ]);
    const streamMessagesInTimeRange = vi.fn(async function* () {
      yield [];
    });
    const player = {
      getReadBoundaries,
      streamMessagesInTimeRange,
      getCurrentTime: () => currentTime,
    } as unknown as Player;

    function FullRangeSpreadProbe() {
      result = usePlotPanelData({
        player,
        config,
        activeTopics: topics,
        hasPlotPaths: true,
        startTime: start,
        endTime: longEnd,
        spreadFocus: true,
      });
      return null;
    }

    await act(async () => root.render(<FullRangeSpreadProbe />));
    await settle();
    expect(getReadBoundaries).toHaveBeenCalledWith({
      start,
      end: longEnd,
      topics,
    });
    expect(streamMessagesInTimeRange).toHaveBeenCalled();
    expect(result?.error).toBeNull();
  });

  it('coalesces <=60s remote recordings into <=24 contiguous reads and samples 16 chunks for >60s remote recordings', async () => {
    const shortEnd = { sec: 12, nsec: 0 };
    const shortCalls: Array<{ start: number; end: number }> = [];
    const shortStream = vi.fn(async function* ({ start: s, end: e }: { start: { sec: number; nsec: number }; end: { sec: number; nsec: number } }) {
      shortCalls.push({ start: s.sec + s.nsec / 1e9, end: e.sec + e.nsec / 1e9 });
      yield [];
    });
    const shortPlayer = {
      getReadBoundaries: vi.fn(async () => Array.from({ length: 60 }, (_, i) => ({ sec: 0, nsec: i * 200_000_000 }))),
      streamMessagesInTimeRange: shortStream,
      getCurrentTime: () => start,
    } as unknown as Player;

    function ShortRemoteProbe() {
      result = usePlotPanelData({
        player: shortPlayer,
        config,
        activeTopics: topics,
        hasPlotPaths: true,
        startTime: start,
        endTime: shortEnd,
        spreadFocus: true,
      });
      return null;
    }

    await act(async () => root.render(<ShortRemoteProbe />));
    await settle();
    // 60 chunks coalesced into <= 24 contiguous pieces covering the full 12s range without gaps.
    expect(shortStream.mock.calls.length).toBeLessThanOrEqual(24);
    shortCalls.sort((a, b) => a.start - b.start);
    expect(shortCalls[0].start).toBe(0);
    expect(shortCalls[shortCalls.length - 1].end).toBe(12);

    const longEnd = { sec: 150, nsec: 0 };
    const longStream = vi.fn(async function* () {
      yield [];
    });
    const longPlayer = {
      getReadBoundaries: vi.fn(async () => Array.from({ length: 120 }, (_, i) => ({ sec: i, nsec: 0 }))),
      streamMessagesInTimeRange: longStream,
      getCurrentTime: () => start,
    } as unknown as Player;

    function LongRemoteProbe() {
      result = usePlotPanelData({
        player: longPlayer,
        config,
        activeTopics: topics,
        hasPlotPaths: true,
        startTime: start,
        endTime: longEnd,
        spreadFocus: true,
      });
      return null;
    }

    await act(async () => root.render(<LongRemoteProbe />));
    await settle();
    expect(longStream).toHaveBeenCalledTimes(16);
  });

  it('ignores non-DOMException AbortError rejections when a range read is aborted', async () => {
    const getMessagesInTimeRange = vi.fn(async () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    });
    const player = { getMessagesInTimeRange } as unknown as Player;
    await act(async () => root.render(<Probe player={player} />));
    await settle();
    expect(result?.error).toBeNull();
  });

  it('passiveLive mode issues zero range scans and renders segments incrementally as messageBus delivers them', async () => {
    messageBus.reset();
    const getReadBoundaries = vi.fn(async () => []);
    const streamMessagesInTimeRange = vi.fn(async function* () {
      yield [];
    });
    const getMessagesInTimeRange = vi.fn(async () => []);
    const player = {
      getReadBoundaries,
      streamMessagesInTimeRange,
      getMessagesInTimeRange,
    } as unknown as Player;

    const panelId = 'Plot!passive-1';
    const makeConfig = (path: string): PlotConfig => ({
      ...defaultPlotConfig(),
      series: [
        createPlotSeries({
          id: 's1',
          topic: '/joint_states',
          path,
          timestampMode: 'receiveTime',
        }),
      ],
    });

    function PassiveProbe({ plotConfig }: { plotConfig: PlotConfig }) {
      result = usePlotPanelData({
        player,
        panelId,
        config: plotConfig,
        activeTopics: ['/joint_states'],
        hasPlotPaths: true,
        startTime: start,
        endTime: end,
        passiveLive: true,
      });
      return null;
    }

    await act(async () => root.render(<PassiveProbe plotConfig={makeConfig('position[:]')} />));
    expect(result?.loading).toBe(false);
    expect(result?.hasReceivedMessages).toBe(false);
    expect(getReadBoundaries).not.toHaveBeenCalled();
    expect(streamMessagesInTimeRange).not.toHaveBeenCalled();
    expect(getMessagesInTimeRange).not.toHaveBeenCalled();

    // Deliver two segments: t=0s and t=6s via messageBus (simulating open backfill + seek).
    const evt0 = {
      topic: '/joint_states',
      receiveTime: { sec: 0, nsec: 0 },
      schemaName: 'sensor_msgs/msg/JointState',
      message: { name: ['j0'], position: [1.25], velocity: [0.5] },
    };
    const evt6 = {
      topic: '/joint_states',
      receiveTime: { sec: 6, nsec: 0 },
      schemaName: 'sensor_msgs/msg/JointState',
      message: { name: ['j0'], position: [2.5], velocity: [1.5] },
    };

    await act(async () => {
      messageBus.update(new Map([[panelId, [evt0, evt6]]]), new Map([['/joint_states', evt6]]));
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(result?.hasReceivedMessages).toBe(true);
    expect(result?.dataset.pointCount).toBe(2);
    expect(Array.from(result?.dataset.data[0] ?? [])).toEqual([0, 6]);
    expect(Array.from(result?.dataset.data[1] ?? [])).toEqual([1.25, 2.5]);

    // Switching JointState field (position -> velocity) reuses passively observed history with zero range reads.
    await act(async () => root.render(<PassiveProbe plotConfig={makeConfig('velocity[:]')} />));
    expect(result?.dataset.pointCount).toBe(2);
    expect(Array.from(result?.dataset.data[1] ?? [])).toEqual([0.5, 1.5]);
    expect(getReadBoundaries).not.toHaveBeenCalled();
    expect(streamMessagesInTimeRange).not.toHaveBeenCalled();
    expect(getMessagesInTimeRange).not.toHaveBeenCalled();
  });
});
