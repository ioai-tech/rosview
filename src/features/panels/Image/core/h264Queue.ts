import {
  containsVideoIdrNal,
  containsVideoSpsNal,
  containsVideoVpsNal,
  isVideoConfigOnly,
  resolveVideoCodecFromFormat,
} from './videoCodec';

export interface H264QueueEntry {
  data: Uint8Array;
  format?: string;
}

export interface H264GopSelection<T> {
  frames: T[];
  droppedFrames: number;
  resync: boolean;
}

export interface H264HardLimitPlan<T> {
  frames: T[];
  droppedFrames: number;
  waitForIdr: boolean;
}

/** Hard overflow never returns a truncated dependency chain for decoding. */
export function applyH264HardLimit<T>(
  frames: readonly T[],
  hardLimitExceeded: boolean,
): H264HardLimitPlan<T> {
  return hardLimitExceeded
    ? { frames: [], droppedFrames: frames.length, waitForIdr: true }
    : { frames: [...frames], droppedFrames: 0, waitForIdr: false };
}

export function isH264ConfigOnly(data: Uint8Array, format?: string): boolean {
  return isVideoConfigOnly(resolveVideoCodecFromFormat(format), data);
}

/** Track the latest ordered SPS/PPS (or VPS/SPS/PPS) generation without collapsing split packets. */
export function updateH264ConfigPackets<T extends H264QueueEntry>(
  packets: readonly T[],
  frame: T,
): T[] {
  const codec = resolveVideoCodecFromFormat(frame.format);
  if (!isVideoConfigOnly(codec, frame.data)) {
    return [...packets];
  }
  if (codec === 'h265') {
    if (containsVideoVpsNal('h265', frame.data)) {
      return [frame];
    }
    if (
      containsVideoSpsNal('h265', frame.data) &&
      packets.some((packet) => containsVideoSpsNal('h265', packet.data))
    ) {
      // Preserve any preceding VPS-only packet when a new SPS/PPS generation
      // arrives without repeating the VPS.
      const vpsOnly = packets.filter(
        (packet) =>
          containsVideoVpsNal('h265', packet.data) &&
          !containsVideoSpsNal('h265', packet.data),
      );
      return [...vpsOnly, frame];
    }
    return [...packets, frame];
  }
  return containsVideoSpsNal('h264', frame.data) ? [frame] : [...packets, frame];
}

/**
 * Select the newest complete random-access suffix.
 *
 * Delta frames are never removed from within the selected GOP. With no newer
 * IDR (including when the only IDR is index 0), the queue is returned intact.
 */
export function selectLatestCompleteH264Gop<T extends H264QueueEntry>(
  frames: readonly T[],
  fallbackConfig: readonly T[] = [],
  forceResync = false,
): H264GopSelection<T> {
  const latestIdrIndex = findLatestH264IdrIndex(frames);
  if (latestIdrIndex < 0) {
    return { frames: [...frames], droppedFrames: 0, resync: false };
  }
  if (latestIdrIndex === 0) {
    if (!forceResync) {
      return { frames: [...frames], droppedFrames: 0, resync: false };
    }
    const codec = resolveVideoCodecFromFormat(frames[0].format);
    const idrContainsSps = containsVideoSpsNal(codec, frames[0].data);
    return {
      frames: idrContainsSps ? [...frames] : [...fallbackConfig, ...frames],
      droppedFrames: 0,
      resync: true,
    };
  }

  const idrFrame = frames[latestIdrIndex];
  const codec = resolveVideoCodecFromFormat(idrFrame.format);
  const idrHasSps = containsVideoSpsNal(codec, idrFrame.data);
  const inQueueConfig = idrHasSps
    ? []
    : findLatestCompleteConfig(frames, latestIdrIndex, codec);
  const configFrames =
    idrHasSps || inQueueConfig.length > 0
      ? inQueueConfig
      : [...fallbackConfig];
  const selected = [...configFrames, ...frames.slice(latestIdrIndex)];
  const droppedFrames = latestIdrIndex - inQueueConfig.length;
  if (droppedFrames === 0) {
    return { frames: [...frames], droppedFrames: 0, resync: false };
  }
  return {
    frames: selected,
    droppedFrames,
    resync: true,
  };
}

function findLatestH264IdrIndex<T extends H264QueueEntry>(frames: readonly T[]): number {
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const frame = frames[index];
    const codec = resolveVideoCodecFromFormat(frame.format);
    if (containsVideoIdrNal(codec, frame.data)) {
      return index;
    }
  }
  return -1;
}

function findLatestCompleteConfig<T extends H264QueueEntry>(
  frames: readonly T[],
  endIndex: number,
  codec: 'h264' | 'h265',
): T[] {
  let startIndex = -1;
  if (codec === 'h265') {
    for (let index = endIndex - 1; index >= 0; index -= 1) {
      const frame = frames[index];
      if (!isVideoConfigOnly('h265', frame.data)) {
        continue;
      }
      if (containsVideoVpsNal('h265', frame.data)) {
        startIndex = index;
        break;
      }
      if (startIndex < 0 && containsVideoSpsNal('h265', frame.data)) {
        startIndex = index;
      }
    }
  } else {
    for (let index = endIndex - 1; index >= 0; index -= 1) {
      const frame = frames[index];
      if (isVideoConfigOnly('h264', frame.data) && containsVideoSpsNal('h264', frame.data)) {
        startIndex = index;
        break;
      }
    }
  }
  if (startIndex < 0) {
    return [];
  }
  return frames
    .slice(startIndex, endIndex)
    .filter((frame) => isVideoConfigOnly(codec, frame.data));
}
