import { Buffer } from 'node:buffer';
import { FRAME_BYTES, findMagic, inspectFrame, trailingMagicPrefix } from './frame.js';

const DEFAULT_LIMIT = 64 * 1024 * 1024;
const MAX_ISSUES = 4096;

export class CaptureDecoder {
  #tail = Buffer.alloc(0);
  #offset = 0;
  #end = false;
  #noiseStart = null;
  #records = [];
  #issues = [];
  #issueCount = 0;
  #received = 0;
  #limit;

  constructor({ maxBytes = DEFAULT_LIMIT } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < FRAME_BYTES) {
      throw new RangeError('invalid maxBytes');
    }
    this.#limit = maxBytes;
  }

  push(chunk) {
    if (this.#end) throw new Error('capture already ended');
    if (!Buffer.isBuffer(chunk)) throw new TypeError('expected binary capture chunk');
    if (this.#received + chunk.length > this.#limit) throw new RangeError('capture exceeds byte limit');
    this.#received += chunk.length;
    const bytes = this.#tail.length ? Buffer.concat([this.#tail, chunk]) : chunk;
    let cursor = 0;
    while (cursor < bytes.length) {
      const start = findMagic(bytes, cursor);
      if (start < 0) {
        const keep = trailingMagicPrefix(bytes, cursor);
        if (cursor < bytes.length - keep) this.#noise(this.#offset + cursor);
        cursor = bytes.length - keep;
        break;
      }
      if (start > cursor) this.#noise(this.#offset + cursor);
      this.#flushNoise(this.#offset + start);
      cursor = start;
      if (start + FRAME_BYTES > bytes.length) break;
      const result = inspectFrame(bytes.subarray(start, start + FRAME_BYTES));
      const offset = this.#offset + start;
      if (result.record) {
        this.#records.push({ ...result.record, offset });
        cursor += FRAME_BYTES;
      } else if (result.trustedBoundary) {
        this.#issue(result.error, offset, FRAME_BYTES, { device: result.device, seq: result.seq });
        cursor += FRAME_BYTES;
      } else {
        this.#issue(result.error, offset, 1);
        cursor++;
      }
    }
    this.#offset += cursor;
    this.#tail = Buffer.from(bytes.subarray(cursor));
  }

  #noise(offset) {
    this.#noiseStart ??= offset;
  }

  #issue(code, offset, length, details = {}) {
    this.#issueCount++;
    if (this.#issues.length < MAX_ISSUES) this.#issues.push({ code, offset, length, ...details });
  }

  #flushNoise(end) {
    if (this.#noiseStart === null) return;
    this.#issue('unframed-bytes', this.#noiseStart, end - this.#noiseStart);
    this.#noiseStart = null;
  }

  finish() {
    if (this.#end) throw new Error('capture already ended');
    this.#end = true;
    this.#flushNoise(this.#offset);
    if (this.#tail.length) this.#issue('truncated-frame', this.#offset, this.#tail.length);
    return {
      records: this.#records,
      issues: this.#issues,
      issueCount: this.#issueCount,
      byteLength: this.#received
    };
  }
}

export async function decodeCapture(chunks, options) {
  const decoder = new CaptureDecoder(options);
  for await (const chunk of chunks) decoder.push(chunk);
  return decoder.finish();
}
