/**
 * @vitest-environment happy-dom
 */
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Sidebar } from './Sidebar';
import { IterablePlayer } from '@/core/players/IterablePlayer';
import { useMessagePipelineStore } from '@/core/pipeline/store';
import type { ISourceHandle } from '@/infra/workers/ISourceHandle';
import type { RosViewExtensionContext } from '@/core/extensions/types';
import { getRosViewMessages } from '@/shared/intl/loadRosViewMessages';

async function waitForCondition(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('Sidebar topic search deduplication and filtering', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    root.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    container.remove();
  });

  it('deduplicates multi-channel topics and keeps topic search accurate across repeated queries', async () => {
    const source: ISourceHandle = {
      async initialize() {
        return {
          topics: [
            { name: '/tf', type: 'tf2_msgs/msg/TFMessage' },
            { name: '/tf', type: 'tf2_msgs/msg/TFMessage' },
            { name: '/robot_description', type: 'unknown' },
            { name: '/robot_description', type: 'std_msgs/msg/String' },
            { name: '/io_teleop/joint_cmd_finger_left', type: 'sensor_msgs/msg/JointState' },
          ],
          datatypes: {},
          start: { sec: 0, nsec: 0 },
          end: { sec: 1, nsec: 0 },
          publishersByTopic: { '/tf': ['pub_a', 'pub_b'] },
          topicStats: {
            '/tf': { messageCount: 25, frequency: 25, durationSec: 1 },
            '/robot_description': { messageCount: 2, frequency: 0, durationSec: 0 },
            '/io_teleop/joint_cmd_finger_left': { messageCount: 10, frequency: 10, durationSec: 1 },
          },
          problems: [],
        };
      },
      async getMessageCursor() {
        return {
          async next() {
            return undefined;
          },
          async nextBatch() {
            return undefined;
          },
          async readUntil() {
            return [];
          },
          async end() {},
        };
      },
      async getBackfillMessages() {
        return [];
      },
      async getTransportDiagnostics() {
        return {
          mode: 'memory',
          crossOriginIsolated: false,
          binaryPayloadThresholdBytes: 0,
          sharedPayloadRing: false,
          droppedPayloads: 0,
          stalePayloadRefs: 0,
        };
      },
      terminate() {},
    };

    const player = new IterablePlayer(source);
    player.setListener((state) => {
      useMessagePipelineStore.getState().setPlayerState(state);
    });
    await player.initialize({});

    expect(useMessagePipelineStore.getState().sortedTopics.map((t) => [t.name, t.type])).toEqual([
      ['/tf', 'tf2_msgs/msg/TFMessage'],
      ['/robot_description', 'std_msgs/msg/String'],
      ['/io_teleop/joint_cmd_finger_left', 'sensor_msgs/msg/JointState'],
    ]);

    const extensionContext = {} as RosViewExtensionContext;
    root.render(
      <IntlProvider locale="en" defaultLocale="en" messages={getRosViewMessages('en')}>
        <Sidebar
          player={player}
          datasets={[]}
          onDatasetSelect={() => {}}
          autoDataQualityScan={false}
          onAutoDataQualityScanChange={() => {}}
          preferencePersistence="off"
          extensionContext={extensionContext}
        />
      </IntlProvider>,
    );

    await waitForCondition(() => container.querySelectorAll('aside [role="button"]').length === 3);
    const input = container.querySelector<HTMLInputElement>('input[name="topic-filter"]')!;
    expect(input).not.toBeNull();

    // Repeated search / clear cycles matching the reported sequence must never
    // leave orphaned /tf or /robot_description rows above "No topics found".
    for (const [query, expectedCount, expectedText] of [
      ['hello', 0, 'No topics found'],
      ['', 3, '/tf'],
      ['world', 0, 'No topics found'],
      ['', 3, '/robot_description'],
      [' left ', 1, '/io_teleop/joint_cmd_finger_left'],
      ['', 3, '/tf'],
      ['hello', 0, 'No topics found'],
    ] as const) {
      setInputValue(input, query);
      await waitForCondition(() => container.querySelectorAll('aside [role="button"]').length === expectedCount);
      const listText = container.querySelector('aside .overflow-auto')?.textContent ?? '';
      expect(listText).toContain(expectedText);
      if (expectedCount === 0) {
        expect(listText).not.toContain('/tf');
        expect(listText).not.toContain('/robot_description');
      }
    }

    player.close();
  });
});
