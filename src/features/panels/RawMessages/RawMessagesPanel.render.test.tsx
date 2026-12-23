/**
 * @vitest-environment happy-dom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRosViewMessages } from '@/shared/intl/loadRosViewMessages';
import { messageBus } from '@/core/pipeline/messageBus';
import { useMessagePipelineStore } from '@/core/pipeline/store';
import type { Player } from '@/core/types/player';
import { RawMessagesPanel } from './RawMessagesPanel';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('RawMessagesPanel row alignment', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    messageBus.reset();
    useMessagePipelineStore.getState().setPlayerState({
      presence: 'ready',
      progress: {},
      activeData: {
        topics: [{ name: '/cam/video', type: 'foxglove.CompressedVideo' }] as never,
        datatypes: new Map() as never,
        publishersByTopic: new Map(),
        startTime: { sec: 0, nsec: 0 },
        endTime: { sec: 10, nsec: 0 },
        currentTime: { sec: 1, nsec: 0 },
        isPlaying: false,
        isLooping: false,
        speed: 1,
        problems: [],
      },
    });
    vi.useFakeTimers();
    globalThis.ResizeObserver ??= class {
      observe(): void {}
      disconnect(): void {}
    } as never;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    messageBus.reset();
    act(() => root.unmount());
    container.remove();
  });

  it('prevents flex-shrinking of the expand-chevron slot on overflowing rows like message and data', async () => {
    const payload = new Uint8Array(256).fill(0xab);
    messageBus.update(
      new Map(),
      new Map([
        [
          '/cam/video',
          {
            topic: '/cam/video',
            receiveTime: { sec: 100, nsec: 123 },
            publishTime: { sec: 100, nsec: 100 },
            schemaName: 'foxglove.CompressedVideo',
            message: {
              frame_id: 'head_color_optical_frame_calibrated',
              format: 'h265',
              data: payload,
            },
          },
        ],
      ]),
    );

    const player = {
      registerSubscriptions: vi.fn(),
      unregisterSubscriptions: vi.fn(),
    } as unknown as Player;

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={getRosViewMessages('en')}>
          <RawMessagesPanel
            player={player}
            panelId="Raw!1"
            topic="/cam/video"
            setConfig={vi.fn()}
          />
        </IntlProvider>,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });

    const copyButtons = [...container.querySelectorAll('[data-testid="raw-messages-copy-field"]')];
    expect(copyButtons.length).toBeGreaterThanOrEqual(6);

    const rowsByKey = new Map<string, HTMLElement>();
    for (const copyBtn of copyButtons) {
      const row = copyBtn.parentElement as HTMLElement;
      const keySpan = row.querySelector('span');
      if (keySpan?.textContent) {
        rowsByKey.set(keySpan.textContent, row);
      }
    }

    // Sibling depth-0 rows: log_time, publish_time, message
    expect(rowsByKey.get('log_time:')?.style.paddingLeft).toBe('4px');
    expect(rowsByKey.get('publish_time:')?.style.paddingLeft).toBe('4px');
    expect(rowsByKey.get('message:')?.style.paddingLeft).toBe('4px');

    // Sibling depth-1 rows: frame_id, format, data
    expect(rowsByKey.get('frame_id:')?.style.paddingLeft).toBe('18px');
    expect(rowsByKey.get('format:')?.style.paddingLeft).toBe('18px');
    expect(rowsByKey.get('data:')?.style.paddingLeft).toBe('18px');

    // Every toggle slot button must carry shrink-0 and uniform w-4 so long
    // values (e.g. message preview or Uint8Array hex) cannot shift the key left.
    for (const [, row] of rowsByKey) {
      const toggleBtn = row.querySelector('button');
      expect(toggleBtn).not.toBeNull();
      expect(toggleBtn!.className).toContain('shrink-0');
      expect(toggleBtn!.className).toContain('w-4');
    }
  });
});
