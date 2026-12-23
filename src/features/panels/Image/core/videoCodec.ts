import {
  containsH264IdrNal,
  getH264ChunkType,
  getH264CodecCandidates,
  parseH264SpsCodec,
  scanH264NalTypes,
} from './h264';
import {
  H265_NAL_SPS,
  H265_NAL_VPS,
  containsH265IdrNal,
  getH265ChunkType,
  getH265CodecCandidates,
  hasH265VclNal,
  isH265ConfigOnly,
  parseH265SpsCodec,
  scanH265NalTypes,
} from './h265';
import { getCompressedKind, type VideoCodecKind } from './imageTypes';

export function resolveVideoCodecFromFormat(format?: string): VideoCodecKind {
  if (format && getCompressedKind(format) === 'h265') {
    return 'h265';
  }
  return 'h264';
}

export function containsVideoIdrNal(codec: VideoCodecKind, data: Uint8Array): boolean {
  return codec === 'h265' ? containsH265IdrNal(data) : containsH264IdrNal(data);
}

export function containsVideoSpsNal(codec: VideoCodecKind, data: Uint8Array): boolean {
  return codec === 'h265'
    ? scanH265NalTypes(data).includes(H265_NAL_SPS)
    : scanH264NalTypes(data).includes(7);
}

export function containsVideoVpsNal(codec: VideoCodecKind, data: Uint8Array): boolean {
  return codec === 'h265' ? scanH265NalTypes(data).includes(H265_NAL_VPS) : false;
}

export function isVideoConfigOnly(codec: VideoCodecKind, data: Uint8Array): boolean {
  if (codec === 'h265') {
    return isH265ConfigOnly(data);
  }
  const nalTypes = scanH264NalTypes(data);
  const hasConfig = nalTypes.some((type) => type === 7 || type === 8);
  const hasVcl = nalTypes.some((type) => type === 1 || type === 5);
  return hasConfig && !hasVcl;
}

export function hasVideoVclNal(codec: VideoCodecKind, data: Uint8Array): boolean {
  if (codec === 'h265') {
    return hasH265VclNal(data);
  }
  return scanH264NalTypes(data).some((nalType) => nalType === 1 || nalType === 5);
}

export function getVideoChunkType(codec: VideoCodecKind, data: Uint8Array): 'key' | 'delta' {
  return codec === 'h265' ? getH265ChunkType(data) : getH264ChunkType(data);
}

export function parseVideoSpsCodec(codec: VideoCodecKind, data: Uint8Array): string | null {
  return codec === 'h265' ? parseH265SpsCodec(data) : parseH264SpsCodec(data);
}

export function getVideoCodecCandidates(codec: VideoCodecKind, data: Uint8Array): string[] {
  return codec === 'h265' ? getH265CodecCandidates(data) : getH264CodecCandidates(data);
}
