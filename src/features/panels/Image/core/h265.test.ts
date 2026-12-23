import { describe, expect, it } from 'vitest';
import {
  annexBToHvcc,
  buildHevcDecoderConfigurationRecord,
  containsH265IdrNal,
  extractH265ParameterSetsAnnexB,
  getH265ChunkType,
  getH265CodecCandidates,
  hasH265VclNal,
  isH265ConfigOnly,
  parseH265ProfileTierLevel,
  parseH265SpsCodec,
  parseH265SpsMetadata,
  prependMissingH265ParameterSets,
  scanH265NalTypes,
  serializeH265ParameterSetSlots,
  unescapeEbspToRbsp,
  updateH265ParameterSetSlots,
} from './h265';

// Realistic HEVC VPS with EBSP emulation prevention bytes (00 00 03):
// profile_space=0, tier=1 ('H'), profile_idc=1 (Main), compat=0x60000000 (-> reversed 6),
// constraint=90.00.00.00.00.00 (-> 90), level_idc=123 (0x7b, Level 4.1 High Tier).
const HEVC_VPS_HIGH_L41 = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x40, 0x01, // NAL type 32 (VPS)
  0x0c, 0x01, 0xff, 0xff,
  0x21, // profile_space=0, tier=1(H), profile_idc=1
  0x60, 0x00, 0x00, 0x03, 0x00, // compat flags 0x60000000 with emulation prevention byte
  0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, // 6 constraint bytes with two 0x03 escapes
  0x7b, // level_idc = 123
  0x97, 0x02, 0x40,
]);

// HEVC SPS Main Profile, Main Tier (L), Level 4.0 (120 = 0x78), constraint 0xB0
const HEVC_SPS_MAIN_L40 = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x42, 0x01, // NAL type 33 (SPS)
  0x01, // vps_id=0, max_sub_layers_minus1=0, temporal_id_nesting=1
  0x01, // profile_space=0, tier=0(L), profile_idc=1
  0x60, 0x00, 0x00, 0x03, 0x00, // compat 0x60000000
  0xb0, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, // constraint 0xB0
  0x78, // level_idc = 120
  0xa0, 0x02, 0x80,
]);

const HEVC_PPS = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x44, 0x01, // NAL type 34 (PPS)
  0xc1, 0x73, 0xd1, 0x89,
]);

const HEVC_IDR_W_RADL = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x26, 0x01, // NAL type 19 (IDR_W_RADL)
  0xaf, 0x08, 0x40,
]);

const HEVC_CRA = new Uint8Array([
  0x00, 0x00, 0x01,
  0x2a, 0x01, // NAL type 21 (CRA_NUT)
  0xaa, 0xbb,
]);

const HEVC_DELTA_WITH_SEI = new Uint8Array([
  0x00, 0x00, 0x00, 0x01,
  0x4e, 0x01, 0x01, 0x03, 0x00, 0x9e, 0xaa, 0x80, // NAL type 39 (PREFIX_SEI)
  0x00, 0x00, 0x00, 0x01,
  0x02, 0x01, 0xd0, 0x4f, 0x25, // NAL type 1 (TRAIL_R)
]);

function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

describe('H.265 / HEVC Annex-B parsing', () => {
  it('scans 3-byte and 4-byte Annex-B NAL unit types', () => {
    const keyframe = concat(HEVC_VPS_HIGH_L41, HEVC_SPS_MAIN_L40, HEVC_PPS, HEVC_IDR_W_RADL);
    expect(scanH265NalTypes(keyframe)).toEqual([32, 33, 34, 19]);
    expect(containsH265IdrNal(keyframe)).toBe(true);
    expect(getH265ChunkType(keyframe)).toBe('key');
    expect(hasH265VclNal(keyframe)).toBe(true);
    expect(isH265ConfigOnly(keyframe)).toBe(false);
  });

  it('classifies SEI + TRAIL_R access units as delta frames', () => {
    expect(scanH265NalTypes(HEVC_DELTA_WITH_SEI)).toEqual([39, 1]);
    expect(containsH265IdrNal(HEVC_DELTA_WITH_SEI)).toBe(false);
    expect(getH265ChunkType(HEVC_DELTA_WITH_SEI)).toBe('delta');
    expect(hasH265VclNal(HEVC_DELTA_WITH_SEI)).toBe(true);
    expect(isH265ConfigOnly(HEVC_DELTA_WITH_SEI)).toBe(false);
  });

  it('recognizes CRA and BLA IRAP NAL units as random-access points', () => {
    expect(scanH265NalTypes(HEVC_CRA)).toEqual([21]);
    expect(containsH265IdrNal(HEVC_CRA)).toBe(true);
    expect(getH265ChunkType(HEVC_CRA)).toBe('key');

    const bla = new Uint8Array([0, 0, 1, 0x20, 0x01, 0x00]); // NAL 16 (BLA_W_LP)
    expect(containsH265IdrNal(bla)).toBe(true);
  });

  it('distinguishes parameter-set-only packets from coded pictures', () => {
    const configOnly = concat(HEVC_VPS_HIGH_L41, HEVC_SPS_MAIN_L40, HEVC_PPS);
    expect(isH265ConfigOnly(configOnly)).toBe(true);
    expect(hasH265VclNal(configOnly)).toBe(false);
    expect(containsH265IdrNal(configOnly)).toBe(false);
    expect(getH265ChunkType(configOnly)).toBe('key');
  });

  it('handles empty or single-byte inputs safely', () => {
    expect(scanH265NalTypes(new Uint8Array())).toEqual([]);
    expect(scanH265NalTypes(new Uint8Array([0x26]))).toEqual([]);
    expect(parseH265SpsCodec(new Uint8Array())).toBeNull();
  });

  it('unescapes consecutive EBSP 00 00 03 emulation prevention bytes', () => {
    const ebsp = new Uint8Array([0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x7b]);
    expect(Array.from(unescapeEbspToRbsp(ebsp, 0, ebsp.length))).toEqual([
      0x60, 0x00, 0x00, 0x00, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00, 0x7b,
    ]);
  });

  it('derives RFC 6381 codec strings from SPS (preferring SPS over VPS)', () => {
    expect(parseH265SpsCodec(HEVC_SPS_MAIN_L40)).toBe('hev1.1.6.L120.B0');
    const ptl = parseH265ProfileTierLevel(HEVC_SPS_MAIN_L40);
    expect(ptl?.hvc1Codec).toBe('hvc1.1.6.L120.B0');
    expect(ptl?.levelIdc).toBe(120);
    expect(ptl?.tierFlag).toBe(0);
  });

  it('falls back to VPS and unescapes High-Tier L4.1 profile_tier_level', () => {
    expect(parseH265SpsCodec(HEVC_VPS_HIGH_L41)).toBe('hev1.1.6.H123.90');
    // Annex-B mode must emit only hev1.* candidates (never hvc1.* without description).
    const annexBCandidates = getH265CodecCandidates(HEVC_VPS_HIGH_L41);
    expect(annexBCandidates.slice(0, 2)).toEqual([
      'hev1.1.6.H123.90',
      'hev1.1.6.L123.90',
    ]);
    expect(annexBCandidates.every((c) => c.startsWith('hev1.'))).toBe(true);

    // HVCC mode prefers hvc1.* with parsed hev1.* secondary fallback.
    expect(getH265CodecCandidates(HEVC_VPS_HIGH_L41, { prefix: 'hvc1' }).slice(0, 4)).toEqual([
      'hvc1.1.6.H123.90',
      'hev1.1.6.H123.90',
      'hvc1.1.6.L123.90',
      'hev1.1.6.L123.90',
    ]);
  });

  it('omits leading zeros on constraint indicator bytes per ISO/IEC 14496-15 §E.3', () => {
    const spsSmallConstraint = new Uint8Array([
      0x00, 0x00, 0x00, 0x01,
      0x42, 0x01,
      0x01,
      0x01, // Main, L-tier
      0x60, 0x00, 0x00, 0x03, 0x00,
      0x00, 0x08, 0x00, 0x00, 0x03, 0x00, 0x00, // constraint [0x00, 0x08, 0, 0, 0, 0]
      0x78,
    ]);
    expect(parseH265SpsCodec(spsSmallConstraint)).toBe('hev1.1.6.L120.0.8');

    const spsZeroConstraint = new Uint8Array([
      0x00, 0x00, 0x00, 0x01,
      0x42, 0x01,
      0x01,
      0x01,
      0x60, 0x00, 0x00, 0x03, 0x00,
      0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x00,
      0x78,
    ]);
    expect(parseH265SpsCodec(spsZeroConstraint)).toBe('hev1.1.6.L120.0');
  });

  it('parses SPS Exp-Golomb chroma/bit-depth/dimension metadata for hvcC', () => {
    // Full HEVC SPS (1280x1088, 4:2:0, 8-bit, max_sub_layers_minus1=0, temporal_id_nesting=1)
    const full420Sps = new Uint8Array([
      0x00, 0x00, 0x00, 0x01,
      0x42, 0x01,
      0x01, 0x21, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x7b,
      0xa0, 0x02, 0x80, 0x80, 0x11, 0x05, 0x96, 0x5d, 0x29, 0x08,
    ]);
    expect(parseH265SpsMetadata(full420Sps)).toEqual({
      maxSubLayersMinus1: 0,
      temporalIdNestingFlag: 1,
      chromaFormatIdc: 1,
      picWidthInLumaSamples: 1280,
      picHeightInLumaSamples: 1088,
      bitDepthLumaMinus8: 0,
      bitDepthChromaMinus8: 0,
    });

    // Synthetic 4:2:2 (chroma_format_idc=2), 10-bit luma/chroma (bit_depth_*_minus8=2),
    // 640x480, conformance_window=0, max_sub_layers_minus1=0, temporal_id_nesting=0.
    // Bits after PTL:
    // sps_id=0 (1), chroma=2 (011), width=640 (641=0b1010000001 -> 9 zeros + 1010000001),
    // height=480 (481=0b111100001 -> 8 zeros + 111100001), conf=0 (0),
    // bit_depth_luma_minus8=2 (011), bit_depth_chroma_minus8=2 (011), stop (1)
    const bits =
      '1' + // sps_id = 0
      '011' + // chroma_format_idc = 2 (4:2:2)
      '0000000001010000001' + // width = 640
      '00000000111100001' + // height = 480
      '0' + // conformance_window_flag = 0
      '011' + // bit_depth_luma_minus8 = 2
      '011' + // bit_depth_chroma_minus8 = 2
      '10000';
    const tailBytes: number[] = [];
    for (let i = 0; i < bits.length; i += 8) {
      tailBytes.push(parseInt(bits.slice(i, i + 8).padEnd(8, '0'), 2));
    }
    const full422Sps = new Uint8Array([
      0x00, 0x00, 0x00, 0x01,
      0x42, 0x01,
      0x00, // vps_id=0, max_sub_layers_minus1=0, temporal_id_nesting=0
      0x04, // RExt profile_idc=4, L-tier
      0x08, 0x00, 0x00, 0x03, 0x00,
      0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00,
      0x78,
      ...tailBytes,
    ]);
    expect(parseH265SpsMetadata(full422Sps)).toEqual({
      maxSubLayersMinus1: 0,
      temporalIdNestingFlag: 0,
      chromaFormatIdc: 2,
      picWidthInLumaSamples: 640,
      picHeightInLumaSamples: 480,
      bitDepthLumaMinus8: 2,
      bitDepthChromaMinus8: 2,
    });

    const hvcc = buildHevcDecoderConfigurationRecord(concat(HEVC_VPS_HIGH_L41, full422Sps, HEVC_PPS));
    expect(hvcc).not.toBeNull();
    expect(hvcc![16] & 0x03).toBe(2); // chromaFormat = 2 (4:2:2)
    expect(hvcc![17] & 0x07).toBe(2); // bitDepthLumaMinus8 = 2
    expect(hvcc![18] & 0x07).toBe(2); // bitDepthChromaMinus8 = 2
    expect((hvcc![21] >> 2) & 0x01).toBe(0); // temporalIdNested = 0
  });

  it('replaces cached VPS/SPS/PPS slots without unbounded growth and prepends only missing ones', () => {
    let slots = { vps: null, sps: null, pps: null };
    slots = updateH265ParameterSetSlots(slots, HEVC_VPS_HIGH_L41);
    slots = updateH265ParameterSetSlots(slots, HEVC_SPS_MAIN_L40);
    slots = updateH265ParameterSetSlots(slots, HEVC_PPS);
    const firstLen = serializeH265ParameterSetSlots(slots)!.byteLength;

    // Repeating split parameter sets across GOPs must replace slots, not append duplicates.
    for (let i = 0; i < 10; i += 1) {
      slots = updateH265ParameterSetSlots(slots, HEVC_VPS_HIGH_L41);
      slots = updateH265ParameterSetSlots(slots, HEVC_SPS_MAIN_L40);
      slots = updateH265ParameterSetSlots(slots, HEVC_PPS);
    }
    const afterLen = serializeH265ParameterSetSlots(slots)!.byteLength;
    expect(afterLen).toBe(firstLen);
    expect(scanH265NalTypes(serializeH265ParameterSetSlots(slots)!)).toEqual([32, 33, 34]);

    // Prepending onto [SPS, PPS, IDR] must prepend only the missing VPS (no duplicate SPS/PPS).
    const partialKeyframe = new Uint8Array(concat(HEVC_SPS_MAIN_L40, HEVC_PPS, HEVC_IDR_W_RADL));
    const repaired = prependMissingH265ParameterSets(partialKeyframe, slots);
    expect(scanH265NalTypes(repaired)).toEqual([32, 33, 34, 19]);
  });

  it('builds a valid ISO 14496-15 hvcC record and converts Annex-B frames to 4-byte HVCC', () => {
    const keyframe = concat(HEVC_VPS_HIGH_L41, HEVC_SPS_MAIN_L40, HEVC_PPS, HEVC_IDR_W_RADL);
    const hvcc = buildHevcDecoderConfigurationRecord(keyframe);
    expect(hvcc).not.toBeNull();
    expect(hvcc![0]).toBe(1); // configurationVersion
    expect(hvcc![21] & 0x03).toBe(3); // lengthSizeMinusOne = 3 (4-byte length prefix)
    expect(hvcc![22]).toBe(3); // 3 arrays: VPS, SPS, PPS

    // Incomplete parameter sets cannot build hvcC.
    expect(buildHevcDecoderConfigurationRecord(concat(HEVC_VPS_HIGH_L41, HEVC_SPS_MAIN_L40))).toBeNull();

    // annexBToHvcc strips VPS/SPS/PPS and length-prefixes remaining NAL units.
    const converted = annexBToHvcc(keyframe);
    const idrPayloadLen = HEVC_IDR_W_RADL.byteLength - 4;
    expect(converted.byteLength).toBe(4 + idrPayloadLen);
    expect(new DataView(converted.buffer).getUint32(0, false)).toBe(idrPayloadLen);
    expect(converted[4]).toBe(0x26);
  });

  it('extracts VPS/SPS/PPS Annex-B parameter sets cleanly', () => {
    const keyframe = concat(HEVC_VPS_HIGH_L41, HEVC_SPS_MAIN_L40, HEVC_PPS, HEVC_IDR_W_RADL);
    const params = extractH265ParameterSetsAnnexB(keyframe);
    expect(params).not.toBeNull();
    expect(scanH265NalTypes(params!)).toEqual([32, 33, 34]);
  });
});
