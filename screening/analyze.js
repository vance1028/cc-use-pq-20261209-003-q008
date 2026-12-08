import { createReadStream } from 'node:fs';
import { Buffer } from 'node:buffer';
import { decodeCapture } from '../capture/decoder.js';
import { readSymbols } from '../reconstruct/symbols.js';
import { readSchedule } from './schedule.js';
import { reconstruct } from '../reconstruct/timeline.js';
import { assessScreenings } from './assessment.js';

export const JSON_LIMIT = 2 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function parseDocument(bytes, name) {
  if (!Buffer.isBuffer(bytes) || bytes.length > JSON_LIMIT) {
    throw new RangeError(`${name} exceeds document limit`);
  }
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch (error) {
    throw new Error(`invalid ${name} JSON: ${error.message}`, { cause: error });
  }
}

export async function readDocument(path, name) {
  const pieces = [];
  let length = 0;
  for await (const chunk of createReadStream(path)) {
    length += chunk.length;
    if (length > JSON_LIMIT) throw new RangeError(`${name} exceeds document limit`);
    pieces.push(chunk);
  }
  return Buffer.concat(pieces, length);
}

export async function analyzeCapture(capture, symbolsBytes, scheduleBytes) {
  const images = readSymbols(parseDocument(symbolsBytes, 'symbols'));
  const schedule = readSchedule(parseDocument(scheduleBytes, 'schedule'));
  const decoded = await decodeCapture(capture);
  const timeline = reconstruct(decoded, images);
  const assessment = assessScreenings(schedule, timeline);
  return {
    version: 1,
    capture: {
      bytes: decoded.byteLength, frames: decoded.records.length,
      issueCount: decoded.issueCount, issues: decoded.issues
    },
    reconstruction: { ...timeline.stats, issues: timeline.issues, coverage: timeline.coverage },
    ...assessment
  };
}

export async function analyzeFiles(paths) {
  const [symbols, schedule] = await Promise.all([
    readDocument(paths.symbols, 'symbols'),
    readDocument(paths.schedule, 'schedule')
  ]);
  return analyzeCapture(createReadStream(paths.capture), symbols, schedule);
}
