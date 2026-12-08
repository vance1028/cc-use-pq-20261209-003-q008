import { requireDigest } from './objects.js';
import { replayCase } from './case.js';
import { compareReports } from '../screening/comparison.js';

export async function compareCases(root, beforeId, afterId) {
  requireDigest(beforeId);
  requireDigest(afterId);
  const before = await replayCase(root, beforeId);
  const after = beforeId === afterId ? before : await replayCase(root, afterId);
  for (const role of ['symbols', 'schedule']) {
    if (before.receipt.objects[role].sha256 !== after.receipt.objects[role].sha256) {
      throw new Error(`cannot compare cases with different archived ${role}`);
    }
  }
  return { before: before.id, after: after.id, ...compareReports(before.report, after.report) };
}
