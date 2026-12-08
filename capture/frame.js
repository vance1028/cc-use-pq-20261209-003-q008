import { Buffer } from 'node:buffer';

export const FRAME_BYTES = 40;
export const UINT32 = 0xffffffff;
const MAGIC = Buffer.from('LUX1');
const VERSION = 1;

export const KINDS = Object.freeze({
  boot: 1,
  clock: 2,
  load: 3,
  unload: 4,
  sample: 5,
  heartbeat: 6
});

const labels = new Map(Object.entries(KINDS).map(([name, code]) => [code, name]));
const table = Uint32Array.from({ length: 256 }, (_, seed) => {
  let word = seed;
  for (let bit = 0; bit < 8; bit++) {
    word = word & 1 ? (word >>> 1) ^ 0xedb88320 : word >>> 1;
  }
  return word >>> 0;
});

export function crc32(bytes) {
  let crc = UINT32;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ table[(crc ^ byte) & 0xff];
  }
  return (crc ^ UINT32) >>> 0;
}

export function isWord(value) {
  return Number.isInteger(value) && value >= 0 && value <= UINT32;
}

function fields(kind, a, b, c, d) {
  switch (kind) {
    case 'boot':
      if (a && !b && !c && !d) return { epoch: a };
      break;
    case 'clock': {
      const wallMs = a + b * (UINT32 + 1);
      if (Number.isSafeInteger(wallMs) && !c && !d) return { wallMs };
      break;
    }
    case 'load':
      if (a && c && d && b + c <= UINT32 + 1) {
        return { image: a, base: b, span: c, generation: d };
      }
      break;
    case 'unload':
      if (a && !b && !c && !d) return { generation: a };
      break;
    case 'sample':
      if (!c && !d) return { pc: a, value: b };
      break;
    case 'heartbeat':
      if (!a && !b && !c && !d) return {};
      break;
  }
  return null;
}

function words(record) {
  switch (record.kind) {
    case 'boot':
      return [record.epoch, 0, 0, 0];
    case 'clock':
      if (!Number.isSafeInteger(record.wallMs) || record.wallMs < 0) {
        throw new RangeError('invalid wall clock');
      }
      return [record.wallMs % (UINT32 + 1), Math.floor(record.wallMs / (UINT32 + 1)), 0, 0];
    case 'load':
      return [record.image, record.base, record.span, record.generation];
    case 'unload':
      return [record.generation, 0, 0, 0];
    case 'sample':
      return [record.pc, record.value, 0, 0];
    case 'heartbeat':
      return [0, 0, 0, 0];
    default:
      throw new RangeError('unknown frame kind');
  }
}

export function encodeFrame(record) {
  const payload = words(record);
  if (![record.device, record.seq, record.tick, ...payload].every(isWord) ||
      record.device === 0 || !fields(record.kind, ...payload)) {
    throw new RangeError('invalid frame fields');
  }
  const bytes = Buffer.alloc(FRAME_BYTES);
  MAGIC.copy(bytes);
  bytes[4] = VERSION;
  bytes[5] = KINDS[record.kind];
  for (const [index, word] of [record.seq, record.device, record.tick, ...payload].entries()) {
    bytes.writeUInt32LE(word, 8 + 4 * index);
  }
  bytes.writeUInt32LE(crc32(bytes.subarray(0, 36)), 36);
  return bytes;
}

export function inspectFrame(bytes) {
  if (bytes.length !== FRAME_BYTES || !bytes.subarray(0, 4).equals(MAGIC)) {
    return { error: 'bad-frame-boundary', trustedBoundary: false };
  }
  if (bytes.readUInt32LE(36) !== crc32(bytes.subarray(0, 36))) {
    return { error: 'bad-crc', trustedBoundary: false };
  }
  const seq = bytes.readUInt32LE(8);
  const device = bytes.readUInt32LE(12);
  const tick = bytes.readUInt32LE(16);
  const payload = [20, 24, 28, 32].map(offset => bytes.readUInt32LE(offset));
  const kind = labels.get(bytes[5]);
  if (bytes[4] !== VERSION) {
    return { error: 'unknown-version', trustedBoundary: true, device, seq };
  }
  const data = fields(kind, ...payload);
  if (!data || !device || bytes.readUInt16LE(6)) {
    return { error: 'invalid-frame', trustedBoundary: true, device, seq };
  }
  return { record: { kind, seq, device, tick, ...data } };
}

export function findMagic(bytes, start) {
  return bytes.indexOf(MAGIC, start);
}

export function trailingMagicPrefix(bytes, start) {
  const maximum = Math.min(3, bytes.length - start);
  for (let count = maximum; count > 0; count--) {
    if (bytes.subarray(bytes.length - count).equals(MAGIC.subarray(0, count))) return count;
  }
  return 0;
}
