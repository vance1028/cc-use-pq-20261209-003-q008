import { CAPTURE_LIMIT, ObjectStore } from './objects.js';
import { replayCase } from './case.js';
import { selectFrames } from '../capture/describe.js';
import { triage } from '../screening/triage.js';

function corresponding(reference, frame) {
  return frame.status === 'verified-frame' && Object.entries(reference.fields)
    .every(([key, value]) => frame.record[key] === value);
}

export async function investigateCase(root, id, screening) {
  const { report, receipt } = await replayCase(root, id);
  const finding = triage(report, screening);
  if (!finding.evidence.length) return { id, ...finding, frames: [] };
  const archive = new ObjectStore(root);
  const capture = archive.streamObject(receipt.objects.capture, CAPTURE_LIMIT);
  const frames = await selectFrames(capture, finding.evidence.map(row => row.offset));
  const verified = finding.evidence.map((reference, index) => {
    const frame = frames[index];
    if (!corresponding(reference, frame)) {
      throw new Error(`frame does not support archived finding at offset ${reference.offset}`);
    }
    return { ...frame, purposes: reference.purposes };
  });
  return { id, ...finding, frames: verified };
}
