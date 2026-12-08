import { open } from 'node:fs/promises';
import { FRAME_BYTES, inspectFrame } from './frame.js';

const MAX_SELECTED_FRAMES = 1024;

export function exactOffsets(offsets) {
  if (!Array.isArray(offsets) || !offsets.length || offsets.length > MAX_SELECTED_FRAMES) {
    throw new TypeError('specify 1–1024 capture offsets');
  }
  const unique = new Set();
  for (const offset of offsets) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER - FRAME_BYTES) {
      throw new TypeError('invalid capture offset');
    }
    if (unique.has(offset)) throw new TypeError('repeated capture offset');
    unique.add(offset);
  }
  return offsets;
}

export function describeFrame(bytes, offset, expected) {
  if (bytes.length < FRAME_BYTES) {
    return { offset, status: 'outside-complete-frame', available: bytes.length };
  }
  const parsed = inspectFrame(bytes);
  const hex = bytes.toString('hex');
  if (!parsed.record) {
    return { offset, status: parsed.error, hex, trustedBoundary: parsed.trustedBoundary };
  }
  const record = parsed.record;
  if (expected && Object.entries(expected).some(([key, value]) => record[key] !== value)) {
    return { offset, status: 'different-record', hex, record };
  }
  return { offset, status: 'verified-frame', hex, record };
}

export async function readSelectedFrames(path, requested) {
  const offsets = exactOffsets(requested);
  const input = await open(path, 'r');
  try {
    const file = await input.stat();
    if (!file.isFile()) throw new TypeError('capture must be a regular file');
    const results = [];
    for (const offset of offsets) {
      const bytes = Buffer.alloc(FRAME_BYTES);
      let length = 0;
      while (length < FRAME_BYTES && offset + length < file.size) {
        const read = await input.read(bytes, length, FRAME_BYTES - length, offset + length);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      results.push(describeFrame(bytes.subarray(0, length), offset));
    }
    return results;
  } finally {
    await input.close();
  }
}

export async function selectFrames(chunks, requested) {
  const offsets = exactOffsets(requested);
  const natural = [...offsets].sort((a, b) => a - b);
  const finished = new Map();
  const active = [];
  let cursor = 0;
  let index = 0;
  for await (const chunk of chunks) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError('expected binary chunk');
    const end = cursor + chunk.length;
    while (index < natural.length && natural[index] < end) {
      active.push({ offset: natural[index++], bytes: Buffer.alloc(FRAME_BYTES), length: 0 });
    }
    for (let i = active.length - 1; i >= 0; i--) {
      const frame = active[i];
      const start = Math.max(frame.offset, cursor);
      const last = Math.min(end, frame.offset + FRAME_BYTES);
      const count = last - start;
      if (count > 0) {
        chunk.copy(frame.bytes, start - frame.offset, start - cursor, last - cursor);
        frame.length += count;
      }
      if (frame.length === FRAME_BYTES) {
        finished.set(frame.offset, frame.bytes);
        active.splice(i, 1);
      }
    }
    cursor = end;
  }
  for (const frame of active) finished.set(frame.offset, frame.bytes.subarray(0, frame.length));
  return offsets.map(offset => describeFrame(finished.get(offset) ?? Buffer.alloc(0), offset));
}
