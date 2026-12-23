export interface AnnexBNalUnit {
  /** Byte offset of the first byte of the NAL header (immediately after start code). */
  start: number;
  /** Exclusive byte offset where the NAL unit ends. */
  end: number;
  /** 6-bit ITU-T H.265 nal_unit_type. */
  nalType: number;
}

export interface H265ProfileTierLevel {
  profileSpace: '' | 'A' | 'B' | 'C';
  tierFlag: 0 | 1;
  profileIdc: number;
  profileCompatibilityFlags: number;
  constraintIndicatorFlags: Uint8Array;
  levelIdc: number;
  /** Unescaped 12-byte profile_tier_level prefix from SPS or VPS RBSP. */
  rawPtl: Uint8Array;
  hev1Codec: string;
  hvc1Codec: string;
}

export interface H265SpsMetadata {
  maxSubLayersMinus1: number;
  temporalIdNestingFlag: 0 | 1;
  chromaFormatIdc: number;
  picWidthInLumaSamples: number;
  picHeightInLumaSamples: number;
  bitDepthLumaMinus8: number;
  bitDepthChromaMinus8: number;
}

export interface H265ParameterSetSlots {
  vps: Uint8Array<ArrayBuffer> | null;
  sps: Uint8Array<ArrayBuffer> | null;
  pps: Uint8Array<ArrayBuffer> | null;
}

// ITU-T H.265 Table 7-1 NAL unit types
export const H265_NAL_BLA_W_LP = 16;
export const H265_NAL_CRA_NUT = 21;
export const H265_NAL_VCL_MAX = 31;
export const H265_NAL_VPS = 32;
export const H265_NAL_SPS = 33;
export const H265_NAL_PPS = 34;

const PROFILE_SPACE_LABELS = ['', 'A', 'B', 'C'] as const;

export function getH265ChunkType(data: Uint8Array): 'key' | 'delta' {
  return containsH265KeyNal(data) ? 'key' : 'delta';
}

/** IRAP pictures (BLA / IDR / CRA, NAL types 16..21) are HEVC random-access points. */
export function containsH265IdrNal(data: Uint8Array): boolean {
  for (const nalType of scanH265NalTypes(data)) {
    if (nalType >= H265_NAL_BLA_W_LP && nalType <= H265_NAL_CRA_NUT) {
      return true;
    }
  }
  return false;
}

export function containsH265KeyNal(data: Uint8Array): boolean {
  for (const nalType of scanH265NalTypes(data)) {
    if (
      (nalType >= H265_NAL_BLA_W_LP && nalType <= H265_NAL_CRA_NUT) ||
      nalType === H265_NAL_VPS ||
      nalType === H265_NAL_SPS ||
      nalType === H265_NAL_PPS
    ) {
      return true;
    }
  }
  return false;
}

export function hasH265VclNal(data: Uint8Array): boolean {
  for (const nalType of scanH265NalTypes(data)) {
    if (nalType >= 0 && nalType <= H265_NAL_VCL_MAX) {
      return true;
    }
  }
  return false;
}

export function isH265ConfigOnly(data: Uint8Array): boolean {
  const nalTypes = scanH265NalTypes(data);
  const hasConfig = nalTypes.some(
    (type) => type === H265_NAL_VPS || type === H265_NAL_SPS || type === H265_NAL_PPS,
  );
  const hasVcl = nalTypes.some((type) => type >= 0 && type <= H265_NAL_VCL_MAX);
  return hasConfig && !hasVcl;
}

export function scanH265NalTypes(data: Uint8Array): number[] {
  return scanH265NalUnits(data).map((unit) => unit.nalType);
}

export function scanH265NalUnits(data: Uint8Array): AnnexBNalUnit[] {
  const starts: Array<{ scStart: number; nalStart: number }> = [];
  let offset = 0;
  while (offset <= data.byteLength - 3) {
    const found = findAnnexBStartCode(data, offset);
    if (!found) {
      break;
    }
    const nalStart = found.index + found.prefixLength;
    if (nalStart < data.byteLength) {
      starts.push({ scStart: found.index, nalStart });
    }
    offset = nalStart + 1;
  }

  if (starts.length === 0) {
    if (data.byteLength < 2) {
      return [];
    }
    return [{ start: 0, end: data.byteLength, nalType: (data[0] >> 1) & 0x3f }];
  }

  const units: AnnexBNalUnit[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i].nalStart;
    const end = i + 1 < starts.length ? starts[i + 1].scStart : data.byteLength;
    if (end - start < 2) {
      continue;
    }
    units.push({
      start,
      end,
      nalType: (data[start] >> 1) & 0x3f,
    });
  }
  return units;
}

/**
 * Remove ITU-T H.265 §7.3.1.1 emulation prevention bytes (`00 00 03` -> `00 00`)
 * from an EBSP slice to recover the RBSP bytes needed for SPS/VPS header parsing.
 */
export function unescapeEbspToRbsp(
  data: Uint8Array,
  start: number,
  end: number,
  maxBytes?: number,
): Uint8Array {
  const limit = maxBytes ?? Math.max(0, end - start);
  const out: number[] = [];
  let zeros = 0;
  for (let i = start; i < end && out.length < limit; i += 1) {
    const b = data[i];
    if (b === 3 && zeros >= 2) {
      zeros = 0;
      continue;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return new Uint8Array(out);
}

/**
 * Parse `profile_tier_level` from an Annex-B HEVC SPS (NAL 33) or VPS (NAL 32)
 * and format ISO/IEC 14496-15 §E.3 `hev1.*` and `hvc1.*` codec strings.
 */
export function parseH265ProfileTierLevel(data: Uint8Array): H265ProfileTierLevel | null {
  const units = scanH265NalUnits(data);

  // Prefer SPS (authoritative for the coded video sequence); fall back to VPS.
  for (const unit of units) {
    if (unit.nalType !== H265_NAL_SPS) {
      continue;
    }
    // SPS RBSP: byte 0 = vps_id(4) | max_sub_layers_minus1(3) | temporal_id_nesting(1),
    // bytes 1..12 = profile_tier_level(1, max_sub_layers_minus1) fixed 12-byte prefix.
    const rbsp = unescapeEbspToRbsp(data, unit.start + 2, unit.end, 13);
    if (rbsp.byteLength >= 13) {
      return formatProfileTierLevel(rbsp.subarray(1, 13));
    }
  }

  for (const unit of units) {
    if (unit.nalType !== H265_NAL_VPS) {
      continue;
    }
    // VPS RBSP: bytes 0..3 = vps header + reserved 0xFFFF,
    // bytes 4..15 = profile_tier_level(1, vps_max_sub_layers_minus1) fixed 12-byte prefix.
    const rbsp = unescapeEbspToRbsp(data, unit.start + 2, unit.end, 16);
    if (rbsp.byteLength >= 16) {
      return formatProfileTierLevel(rbsp.subarray(4, 16));
    }
  }

  return null;
}

export function parseH265SpsCodec(data: Uint8Array): string | null {
  return parseH265ProfileTierLevel(data)?.hev1Codec ?? null;
}

/**
 * Parse core SPS RBSP fields (`chroma_format_idc`, `bit_depth_*_minus8`,
 * `sps_max_sub_layers_minus1`, `sps_temporal_id_nesting_flag`, coded size)
 * using an Exp-Golomb bit reader so `hvcC` accurately describes 4:2:0/4:2:2/4:4:4,
 * 8/10/12-bit, and multi-temporal-layer bitstreams.
 */
export function parseH265SpsMetadata(data: Uint8Array): H265SpsMetadata | null {
  for (const unit of scanH265NalUnits(data)) {
    if (unit.nalType !== H265_NAL_SPS) {
      continue;
    }
    const rbsp = unescapeEbspToRbsp(data, unit.start + 2, unit.end, 128);
    if (rbsp.byteLength < 14) {
      return null;
    }
    const reader = new BitReader(rbsp);
    reader.readBits(4); // sps_video_parameter_set_id
    const maxSubLayersMinus1 = reader.readBits(3);
    const temporalIdNestingFlag: 0 | 1 = reader.readBits(1) === 1 ? 1 : 0;
    // Skip profile_tier_level(1, maxSubLayersMinus1): fixed 96-bit general prefix
    if (!reader.skipBits(96)) {
      return null;
    }
    if (maxSubLayersMinus1 > 0) {
      const subLayerProfilePresent: number[] = [];
      const subLayerLevelPresent: number[] = [];
      for (let i = 0; i < maxSubLayersMinus1; i += 1) {
        const p = reader.readBits(1);
        const l = reader.readBits(1);
        if (p < 0 || l < 0) return null;
        subLayerProfilePresent.push(p);
        subLayerLevelPresent.push(l);
      }
      for (let i = maxSubLayersMinus1; i < 8; i += 1) {
        if (!reader.skipBits(2)) return null;
      }
      for (let i = 0; i < maxSubLayersMinus1; i += 1) {
        if (subLayerProfilePresent[i] && !reader.skipBits(88)) return null;
        if (subLayerLevelPresent[i] && !reader.skipBits(8)) return null;
      }
    }

    const spsId = reader.readUE();
    const chromaFormatIdc = reader.readUE();
    if (spsId < 0 || chromaFormatIdc < 0 || chromaFormatIdc > 3) {
      return null;
    }
    if (chromaFormatIdc === 3 && reader.readBits(1) < 0) {
      return null;
    }
    const picWidthInLumaSamples = reader.readUE();
    const picHeightInLumaSamples = reader.readUE();
    const conformanceWindowFlag = reader.readBits(1);
    if (picWidthInLumaSamples <= 0 || picHeightInLumaSamples <= 0 || conformanceWindowFlag < 0) {
      return null;
    }
    if (conformanceWindowFlag === 1) {
      if (
        reader.readUE() < 0 ||
        reader.readUE() < 0 ||
        reader.readUE() < 0 ||
        reader.readUE() < 0
      ) {
        return null;
      }
    }
    const bitDepthLumaMinus8 = reader.readUE();
    const bitDepthChromaMinus8 = reader.readUE();
    if (
      bitDepthLumaMinus8 < 0 ||
      bitDepthLumaMinus8 > 7 ||
      bitDepthChromaMinus8 < 0 ||
      bitDepthChromaMinus8 > 7
    ) {
      return null;
    }

    return {
      maxSubLayersMinus1,
      temporalIdNestingFlag,
      chromaFormatIdc,
      picWidthInLumaSamples,
      picHeightInLumaSamples,
      bitDepthLumaMinus8,
      bitDepthChromaMinus8,
    };
  }
  return null;
}

/**
 * Decoder codec string candidates ordered from exact bitstream profile/tier/level
 * to broadly compatible Main/Main10 fallbacks.
 *
 * Per ISO/IEC 14496-15 & W3C WebCodecs HEVC registration:
 * - Annex-B mode (`prefix: 'hev1'`, `description` omitted) uses `hev1.*` only
 *   because `hvc1.*` forbids in-band parameter sets.
 * - HVCC mode (`prefix: 'hvc1'`, `description` present) prefers `hvc1.*` with
 *   exact `hev1.*` secondary fallback.
 */
export function getH265CodecCandidates(
  data: Uint8Array,
  options: { prefix?: 'hev1' | 'hvc1' } = {},
): string[] {
  const parsed = parseH265ProfileTierLevel(data);
  const preferHvc1 = options.prefix === 'hvc1';

  const candidates: Array<string | null> = [];
  if (parsed) {
    if (preferHvc1) {
      candidates.push(parsed.hvc1Codec, parsed.hev1Codec);
      if (parsed.tierFlag === 1) {
        candidates.push(
          parsed.hvc1Codec.replace(/\.H(\d+)\./, '.L$1.'),
          parsed.hev1Codec.replace(/\.H(\d+)\./, '.L$1.'),
        );
      }
    } else {
      candidates.push(parsed.hev1Codec);
      if (parsed.tierFlag === 1) {
        candidates.push(parsed.hev1Codec.replace(/\.H(\d+)\./, '.L$1.'));
      }
    }
  }

  const fallbacks = preferHvc1
    ? [
        'hvc1.1.6.L120.90',
        'hvc1.1.6.L93.B0',
        'hvc1.1.6.L123.B0',
        'hvc1.1.6.L150.B0',
        'hvc1.2.4.L120.90',
      ]
    : [
        'hev1.1.6.L120.90',
        'hev1.1.6.L93.B0',
        'hev1.1.6.L123.B0',
        'hev1.1.6.L150.B0',
        'hev1.2.4.L120.90',
      ];

  candidates.push(...fallbacks);
  return [...new Set(candidates.filter((c): c is string => c != null))];
}

/**
 * Update per-NAL-type cached VPS/SPS/PPS slots from an Annex-B buffer,
 * replacing older parameter sets in place so split-packet streams never grow
 * unboundedly.
 */
export function updateH265ParameterSetSlots(
  current: H265ParameterSetSlots,
  data: Uint8Array,
): H265ParameterSetSlots {
  let vps = current.vps;
  let sps = current.sps;
  let pps = current.pps;
  let changed = false;

  for (const unit of scanH265NalUnits(data)) {
    if (
      unit.nalType !== H265_NAL_VPS &&
      unit.nalType !== H265_NAL_SPS &&
      unit.nalType !== H265_NAL_PPS
    ) {
      continue;
    }
    const framed = wrapNalUnitAnnexB(data, unit.start, unit.end);
    if (unit.nalType === H265_NAL_VPS) {
      vps = framed;
      changed = true;
    } else if (unit.nalType === H265_NAL_SPS) {
      sps = framed;
      changed = true;
    } else {
      pps = framed;
      changed = true;
    }
  }

  return changed ? { vps, sps, pps } : current;
}

/** Assemble cached VPS/SPS/PPS slots into a single Annex-B buffer. */
export function serializeH265ParameterSetSlots(
  slots: H265ParameterSetSlots,
): Uint8Array<ArrayBuffer> | null {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  if (slots.vps) parts.push(slots.vps);
  if (slots.sps) parts.push(slots.sps);
  if (slots.pps) parts.push(slots.pps);
  if (parts.length === 0) {
    return null;
  }
  return concatBuffers(parts);
}

/**
 * Prepend only the cached VPS/SPS/PPS NAL units that are missing from an IRAP
 * keyframe so hardware decoders receive complete parameter sets without
 * duplicating ones already inline.
 */
export function prependMissingH265ParameterSets(
  data: Uint8Array<ArrayBuffer>,
  slots: H265ParameterSetSlots,
): Uint8Array<ArrayBuffer> {
  const nalTypes = scanH265NalTypes(data);
  const prefix: Uint8Array<ArrayBuffer>[] = [];
  if (slots.vps && !nalTypes.includes(H265_NAL_VPS)) prefix.push(slots.vps);
  if (slots.sps && !nalTypes.includes(H265_NAL_SPS)) prefix.push(slots.sps);
  if (slots.pps && !nalTypes.includes(H265_NAL_PPS)) prefix.push(slots.pps);
  if (prefix.length === 0) {
    return data;
  }
  return concatBuffers([...prefix, data]);
}

/**
 * Extract raw Annex-B parameter-set NAL units (VPS=32, SPS=33, PPS=34) with
 * 4-byte start codes so they can be retained across GOPs or packed into hvcC.
 */
export function extractH265ParameterSetsAnnexB(data: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const units = scanH265NalUnits(data).filter(
    (u) => u.nalType === H265_NAL_VPS || u.nalType === H265_NAL_SPS || u.nalType === H265_NAL_PPS,
  );
  if (units.length === 0) {
    return null;
  }
  let total = 0;
  for (const u of units) {
    total += 4 + (u.end - u.start);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let pos = 0;
  for (const u of units) {
    out[pos] = 0;
    out[pos + 1] = 0;
    out[pos + 2] = 0;
    out[pos + 3] = 1;
    pos += 4;
    out.set(data.subarray(u.start, u.end), pos);
    pos += u.end - u.start;
  }
  return out;
}

/**
 * Build an ISO/IEC 14496-15 §8.3.3.1.2 `HEVCDecoderConfigurationRecord` (`hvcC`)
 * from an Annex-B buffer containing VPS (32), SPS (33), and PPS (34).
 * Used as fallback `VideoDecoderConfig.description` on platforms that require
 * out-of-band hvcC configuration rather than pure Annex-B.
 */
export function buildHevcDecoderConfigurationRecord(
  data: Uint8Array,
): Uint8Array<ArrayBuffer> | null {
  const ptl = parseH265ProfileTierLevel(data);
  if (!ptl) {
    return null;
  }
  const vps: Uint8Array[] = [];
  const sps: Uint8Array[] = [];
  const pps: Uint8Array[] = [];
  for (const u of scanH265NalUnits(data)) {
    const slice = data.subarray(u.start, u.end);
    if (u.nalType === H265_NAL_VPS) vps.push(slice);
    else if (u.nalType === H265_NAL_SPS) sps.push(slice);
    else if (u.nalType === H265_NAL_PPS) pps.push(slice);
  }
  if (vps.length === 0 || sps.length === 0 || pps.length === 0) {
    return null;
  }

  const arrays: Array<[number, Uint8Array[]]> = [
    [H265_NAL_VPS, vps],
    [H265_NAL_SPS, sps],
    [H265_NAL_PPS, pps],
  ];

  let total = 23;
  for (const [, list] of arrays) {
    total += 3;
    for (const nalu of list) {
      total += 2 + nalu.byteLength;
    }
  }

  const spsMeta = parseH265SpsMetadata(data);
  const chromaFormat = spsMeta ? spsMeta.chromaFormatIdc & 0x03 : 1;
  const fallbackBitDepth = ptl.profileIdc === 2 ? 2 : 0;
  const bitDepthLumaMinus8 = spsMeta ? spsMeta.bitDepthLumaMinus8 & 0x07 : fallbackBitDepth;
  const bitDepthChromaMinus8 = spsMeta ? spsMeta.bitDepthChromaMinus8 & 0x07 : fallbackBitDepth;
  const numTemporalLayers = spsMeta ? (spsMeta.maxSubLayersMinus1 + 1) & 0x07 : 1;
  const temporalIdNested = spsMeta ? spsMeta.temporalIdNestingFlag : 1;

  const out = new Uint8Array(new ArrayBuffer(total));
  const view = new DataView(out.buffer);
  out[0] = 1; // configurationVersion
  out.set(ptl.rawPtl, 1); // bytes 1..12: profile_tier_level
  out[13] = 0xf0; // reserved(4) + min_spatial_segmentation_idc[11:8]
  out[14] = 0x00; // min_spatial_segmentation_idc[7:0]
  out[15] = 0xfc; // reserved(6) + parallelismType(2)
  out[16] = 0xfc | chromaFormat; // reserved(6) + chromaFormat
  out[17] = 0xf8 | bitDepthLumaMinus8; // reserved(5) + bitDepthLumaMinus8
  out[18] = 0xf8 | bitDepthChromaMinus8; // reserved(5) + bitDepthChromaMinus8
  out[19] = 0x00; // avgFrameRate hi
  out[20] = 0x00; // avgFrameRate lo
  // constantFrameRate(2)=0 | numTemporalLayers(3) | temporalIdNested(1) | lengthSizeMinusOne(2)=3
  out[21] = (numTemporalLayers << 3) | (temporalIdNested << 2) | 0x03;
  out[22] = arrays.length;

  let pos = 23;
  for (const [nalType, list] of arrays) {
    out[pos] = 0x80 | nalType; // array_completeness=1
    pos += 1;
    view.setUint16(pos, list.length, false);
    pos += 2;
    for (const nalu of list) {
      view.setUint16(pos, nalu.byteLength, false);
      pos += 2;
      out.set(nalu, pos);
      pos += nalu.byteLength;
    }
  }

  return out;
}

/**
 * Convert an Annex-B HEVC access unit into 4-byte length-prefixed HVCC framing
 * (stripping in-band VPS/SPS/PPS which live in `VideoDecoderConfig.description`).
 */
export function annexBToHvcc(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const units = scanH265NalUnits(data).filter(
    (u) => u.nalType !== H265_NAL_VPS && u.nalType !== H265_NAL_SPS && u.nalType !== H265_NAL_PPS,
  );
  let total = 0;
  for (const u of units) {
    total += 4 + (u.end - u.start);
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  const view = new DataView(out.buffer);
  let pos = 0;
  for (const u of units) {
    const len = u.end - u.start;
    view.setUint32(pos, len, false);
    pos += 4;
    out.set(data.subarray(u.start, u.end), pos);
    pos += len;
  }
  return out;
}

function formatProfileTierLevel(ptl: Uint8Array): H265ProfileTierLevel {
  const byte0 = ptl[0];
  const profileSpace = PROFILE_SPACE_LABELS[(byte0 >> 6) & 0x03];
  const tierFlag: 0 | 1 = ((byte0 >> 5) & 0x01) === 1 ? 1 : 0;
  const profileIdc = byte0 & 0x1f;

  const compatFlags =
    (((ptl[1] << 24) | (ptl[2] << 16) | (ptl[3] << 8) | ptl[4]) >>> 0);
  const reversedCompat = reverseBits32(compatFlags);
  const compatHex = reversedCompat.toString(16).toUpperCase();

  const constraintBytes = ptl.slice(5, 11);
  let lastNonZero = constraintBytes.length - 1;
  while (lastNonZero > 0 && constraintBytes[lastNonZero] === 0) {
    lastNonZero -= 1;
  }
  const constraintParts: string[] = [];
  for (let i = 0; i <= lastNonZero; i += 1) {
    // ISO/IEC 14496-15 §E.3 omits leading zeros on each constraint byte.
    constraintParts.push(constraintBytes[i].toString(16).toUpperCase());
  }
  const constraintHex = constraintParts.join('.');

  const levelIdc = ptl[11];
  const tierChar = tierFlag === 1 ? 'H' : 'L';
  const suffix = `${profileSpace}${profileIdc}.${compatHex}.${tierChar}${levelIdc}.${constraintHex}`;

  return {
    profileSpace,
    tierFlag,
    profileIdc,
    profileCompatibilityFlags: compatFlags,
    constraintIndicatorFlags: constraintBytes,
    levelIdc,
    rawPtl: ptl.slice(0, 12),
    hev1Codec: `hev1.${suffix}`,
    hvc1Codec: `hvc1.${suffix}`,
  };
}

function reverseBits32(value: number): number {
  let v = value >>> 0;
  let result = 0;
  for (let i = 0; i < 32; i += 1) {
    result = ((result << 1) | (v & 1)) >>> 0;
    v >>>= 1;
  }
  return result >>> 0;
}

function wrapNalUnitAnnexB(
  data: Uint8Array,
  start: number,
  end: number,
): Uint8Array<ArrayBuffer> {
  const len = end - start;
  const out = new Uint8Array(new ArrayBuffer(4 + len));
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  out[3] = 1;
  out.set(data.subarray(start, end), 4);
  return out;
}

function concatBuffers(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

class BitReader {
  #data: Uint8Array;
  #bitPos = 0;
  #totalBits: number;

  public constructor(data: Uint8Array) {
    this.#data = data;
    this.#totalBits = data.byteLength * 8;
  }

  public skipBits(count: number): boolean {
    if (count < 0 || this.#bitPos + count > this.#totalBits) {
      return false;
    }
    this.#bitPos += count;
    return true;
  }

  public readBits(count: number): number {
    if (count < 0 || count > 31 || this.#bitPos + count > this.#totalBits) {
      return -1;
    }
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      const byteIdx = this.#bitPos >> 3;
      const bitIdx = 7 - (this.#bitPos & 7);
      val = (val << 1) | ((this.#data[byteIdx] >> bitIdx) & 1);
      this.#bitPos += 1;
    }
    return val;
  }

  public readUE(): number {
    let leadingZeros = 0;
    let foundOne = false;
    while (this.#bitPos < this.#totalBits) {
      const bit = this.readBits(1);
      if (bit < 0) return -1;
      if (bit === 1) {
        foundOne = true;
        break;
      }
      leadingZeros += 1;
      if (leadingZeros > 30) return -1;
    }
    if (!foundOne) {
      return -1;
    }
    if (leadingZeros === 0) {
      return 0;
    }
    const suffix = this.readBits(leadingZeros);
    if (suffix < 0) {
      return -1;
    }
    return ((1 << leadingZeros) - 1) + suffix;
  }
}

function findAnnexBStartCode(
  data: Uint8Array,
  offset: number,
): { index: number; prefixLength: 3 | 4 } | null {
  for (let i = offset; i <= data.byteLength - 3; i += 1) {
    if (data[i] !== 0 || data[i + 1] !== 0) {
      continue;
    }
    if (data[i + 2] === 1) {
      return { index: i, prefixLength: 3 };
    }
    if (i + 3 < data.byteLength && data[i + 2] === 0 && data[i + 3] === 1) {
      return { index: i, prefixLength: 4 };
    }
  }
  return null;
}
