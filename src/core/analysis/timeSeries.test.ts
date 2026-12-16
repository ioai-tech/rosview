import { describe, expect, it } from 'vitest';
import type { MessageEvent } from '@/core/types/ros';
import { resolvePlotEventTimestamp } from './timeSeries';

function makeEvent(receiveSec: number, headerSec?: number): MessageEvent {
  return {
    topic: '/joint_states',
    schemaName: 'sensor_msgs/msg/JointState',
    receiveTime: { sec: receiveSec, nsec: 0 },
    message:
      headerSec != null
        ? { header: { stamp: { sec: headerSec, nsec: 0 } }, position: [1] }
        : { position: [1] },
  };
}

describe('resolvePlotEventTimestamp', () => {
  const logStart = { sec: 1000, nsec: 0 };
  const logEnd = { sec: 1030, nsec: 0 };

  it('uses header.stamp when within log range and close to receiveTime', () => {
    const res = resolvePlotEventTimestamp(makeEvent(1005, 1004.95), 'headerStamp', logStart, logEnd);
    expect(res.source).toBe('headerStamp');
    expect(res.time.sec).toBe(1004.95);
  });

  it('consistently falls back to receiveTime when header.stamp has a multi-second clock skew', () => {
    // Clock skewed -3 s behind recorder: early messages are before logStart and later ones enter
    // [logStart, logEnd]. Both must consistently fall back to receiveTime to avoid folded curves.
    const early = resolvePlotEventTimestamp(makeEvent(1001, 998), 'headerStamp', logStart, logEnd);
    const later = resolvePlotEventTimestamp(makeEvent(1005, 1002), 'headerStamp', logStart, logEnd);
    expect(early.source).toBe('receiveTime');
    expect(early.time.sec).toBe(1001);
    expect(later.source).toBe('receiveTime');
    expect(later.time.sec).toBe(1005);
  });

  it('falls back to receiveTime for unset epoch-zero header stamps', () => {
    const res = resolvePlotEventTimestamp(makeEvent(1005, 0), 'headerStamp', logStart, logEnd);
    expect(res.source).toBe('receiveTime');
    expect(res.time.sec).toBe(1005);
  });
});
