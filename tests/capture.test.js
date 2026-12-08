import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeCapture, CaptureDecoder } from '../capture/decoder.js';
import { crc32, encodeFrame, inspectFrame, FRAME_BYTES, UINT32 } from '../capture/frame.js';
import { selectFrames } from '../capture/describe.js';
import { trainingCapture } from '../capture/controller.js';

const encode = (kind, fields = {}) => encodeFrame({
  kind, seq: 0, tick: 17, device: 4, ...fields
});

function rewriteChecksum(bytes) {
  bytes.writeUInt32LE(crc32(bytes.subarray(0, 36)), 36);
  return bytes;
}

function groups(bytes, size) {
  const chunks = [];
  for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
  return chunks;
}

test('frames have fixed field positions and IEEE CRC32', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const record = encode('load', { image: 8, base: 0x10a000, span: 0x381, generation: 19, seq: 9 });
  assert.equal(record.length, FRAME_BYTES);
  assert.equal(record.toString('ascii', 0, 4), 'LUX1');
  assert.equal(record.readUInt32LE(8), 9);
  assert.equal(record.readUInt32LE(12), 4);
  assert.equal(record.readUInt32LE(24), 0x10a000);
  assert.deepEqual(inspectFrame(record).record, {
    kind: 'load', seq: 9, device: 4, tick: 17, image: 8, base: 0x10a000, span: 0x381, generation: 19
  });
});

test('wall words preserve values above 32 bits and reject unsafe integers', () => {
  const maximum = Number.MAX_SAFE_INTEGER;
  const frame = encode('clock', { wallMs: maximum });
  assert.equal(frame.readUInt32LE(20), UINT32);
  assert.equal(frame.readUInt32LE(24), 0x1fffff);
  assert.equal(inspectFrame(frame).record.wallMs, maximum);
  assert.throws(() => encode('clock', { wallMs: maximum + 1 }), /invalid wall clock/);
  frame.writeUInt32LE(0x200000, 24);
  assert.equal(inspectFrame(rewriteChecksum(frame)).error, 'invalid-frame');
});

test('addresses at the end of the word remain valid without wrapping the range', () => {
  const valid = encode('load', { image: 2, base: UINT32, span: 1, generation: 1 });
  assert.equal(inspectFrame(valid).record.base, UINT32);
  assert.throws(() => encode('load', { image: 2, base: UINT32, span: 2, generation: 1 }));
  assert.throws(() => encode('boot', { epoch: 0 }));
  assert.throws(() => encode('heartbeat', { device: 0 }));
  assert.throws(() => encode('sample', { pc: -1, value: 0 }));
});

test('integrity and semantics are distinct in the byte-level verdict', () => {
  const unrecognized = encode('heartbeat');
  unrecognized[4] = 2;
  assert.deepEqual(inspectFrame(rewriteChecksum(unrecognized)), {
    error: 'unknown-version', trustedBoundary: true, device: 4, seq: 0
  });
  const reserved = encode('heartbeat');
  reserved[6] = 1;
  assert.equal(inspectFrame(rewriteChecksum(reserved)).error, 'invalid-frame');
  reserved[19] = 1;
  assert.deepEqual(inspectFrame(reserved), { error: 'bad-crc', trustedBoundary: false });
  assert.equal(inspectFrame(Buffer.alloc(FRAME_BYTES)).error, 'bad-frame-boundary');
});

test('split invariance preserves noise, failed checksum, version and terminal offsets', async () => {
  const boot = encode('boot', { epoch: 1 });
  const corrupt = encode('sample', { seq: 1, pc: 104, value: 2 });
  corrupt[24] = 15;
  const future = encode('clock', { seq: 2, wallMs: 800 });
  future[4] = 9;
  rewriteChecksum(future);
  const final = encode('heartbeat', { seq: 3 });
  const data = Buffer.concat([Buffer.from([9, 8, 7]), boot, corrupt, future, final, Buffer.from('LUX1\x01')]);
  const expected = await decodeCapture([data]);
  assert.deepEqual(expected.records.map(row => [row.kind, row.offset]), [['boot', 3], ['heartbeat', 123]]);
  assert.deepEqual(expected.issues.map(row => [row.code, row.offset, row.length]), [
    ['unframed-bytes', 0, 3], ['bad-crc', 43, 1], ['unframed-bytes', 44, 39],
    ['unknown-version', 83, 40], ['truncated-frame', 163, 5]
  ]);
  for (const size of [1, 2, 3, 4, 7, 19, 39, 40, 41, 79, 161]) {
    assert.deepEqual(await decodeCapture(groups(data, size)), expected, `chunk size ${size}`);
  }
});

test('a false header never consumes a later valid header', async () => {
  const falseHeader = Buffer.from('LUX1padding');
  const valid = encode('boot', { epoch: 9 });
  const decoded = await decodeCapture(groups(Buffer.concat([falseHeader, valid]), 6));
  assert.equal(decoded.records.length, 1);
  assert.equal(decoded.records[0].offset, falseHeader.length);
  assert.equal(decoded.issues[0].code, 'bad-crc');
});

test('noise diagnostics are capped without losing the issue count', async () => {
  const invalid = encode('heartbeat');
  invalid[4] = 88;
  rewriteChecksum(invalid);
  const count = 4100;
  const decoded = await decodeCapture(Array.from({ length: count }, () => invalid));
  assert.equal(decoded.issues.length, 4096);
  assert.equal(decoded.issueCount, count);
  assert.equal(decoded.records.length, 0);
  assert.equal(decoded.byteLength, count * FRAME_BYTES);
});

test('finite byte limit and decoder lifecycle are enforced', () => {
  const decoder = new CaptureDecoder({ maxBytes: FRAME_BYTES });
  assert.throws(() => decoder.push(new Uint8Array(1)), /binary capture chunk/);
  decoder.push(encode('heartbeat'));
  assert.throws(() => decoder.push(Buffer.from([1])), /exceeds byte limit/);
  assert.equal(decoder.finish().byteLength, FRAME_BYTES);
  assert.throws(() => decoder.push(Buffer.alloc(0)), /already ended/);
  assert.throws(() => decoder.finish(), /already ended/);
  assert.throws(() => new CaptureDecoder({ maxBytes: FRAME_BYTES - 1 }));
});

test('partial frame reads preserve requested offsets and availability', async () => {
  const frame = encode('heartbeat');
  const data = Buffer.concat([frame, frame, frame.subarray(0, 7)]);
  const actual = await selectFrames(groups(data, 3), [40, 88, 0, 80, 1]);
  assert.deepEqual(actual.map(row => [row.offset, row.status]), [
    [40, 'verified-frame'], [88, 'outside-complete-frame'], [0, 'verified-frame'],
    [80, 'outside-complete-frame'], [1, 'bad-frame-boundary']
  ]);
  assert.equal(actual[1].available, 0);
  assert.equal(actual[3].available, 7);
  assert.equal(actual[0].hex, frame.toString('hex'));
  await assert.rejects(() => selectFrames([data], [0, 0]), /repeated/);
});

test('running the training controller yields real relocated PCs and a 32-bit wrap', async () => {
  const frames = await trainingCapture('incident');
  const report = await decodeCapture(frames);
  const city = report.records.filter(row => row.device === 1);
  const hill = report.records.filter(row => row.device === 2);
  const cityLoad = city.find(row => row.kind === 'load');
  const hillLoad = hill.find(row => row.kind === 'load');
  assert.notEqual(cityLoad.base, hillLoad.base);
  assert.equal(city.find(row => row.kind === 'sample').pc - cityLoad.base, 20);
  assert.equal(hill.find(row => row.kind === 'sample').pc - hillLoad.base, 20);
  assert.ok(city.at(-1).tick < city[0].tick);
  assert.ok(hill.at(-1).tick > hill[0].tick);
  assert.equal(report.issues.length, 0);
});
