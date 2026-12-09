const MARKERS = ['request', 'picture', 'assist', 'stop'];

function check(kind, subject, detail, offsets = []) {
  return { kind, subject, detail, offsets };
}

function offsetsOf(evidence) {
  return evidence.map(row => row.offset);
}

function timingChecks(screening) {
  const checks = [];
  for (const name of MARKERS) {
    const marker = screening[name];
    if (marker.state === 'late') {
      checks.push(check('deadline-observed', name, { delayMs: marker.delayMs }, offsetsOf(marker.evidence)));
    } else if (marker.state === 'missing') {
      checks.push(check('milestone-absent', name, { window: screening.window }));
    } else if (marker.state === 'undetermined') {
      checks.push(check('milestone-unconfirmed', name, { window: screening.window }));
    }
  }
  return checks;
}

function interruptionChecks(screening) {
  return screening.interruptions.map(entry =>
    check('signal-interruption', 'picture', {
      ending: entry.state,
      durationMs: entry.durationMs,
      reasonCode: entry.reasonCode
    }, offsetsOf(entry.evidence)));
}

function clipCoverage(screening, spans) {
  const { opensMs, closesMs } = screening.window;
  return spans.filter(span => span.device === screening.device &&
    span.startMs < closesMs && span.endMs > opensMs).map(span => ({
    epoch: span.epoch,
    run: span.run,
    bootOffset: span.bootOffset,
    startMs: Math.max(span.startMs, opensMs),
    endMs: Math.min(span.endMs, closesMs)
  }));
}

function planEvidence(screening, spans) {
  const references = new Map();
  const add = (offset, purpose, fields) => {
    let entry = references.get(offset);
    if (!entry) {
      entry = { offset, purposes: [], fields };
      references.set(offset, entry);
    }
    if (!entry.purposes.includes(purpose)) entry.purposes.push(purpose);
  };
  const visit = (row, purpose) => {
    add(row.offset, purpose, { kind: 'sample', device: row.device, seq: row.seq, pc: row.pc });
    if (row.loadOffset !== undefined) {
      add(row.loadOffset, 'mapping', { kind: 'load', device: row.device });
    }
    add(row.bootOffset, 'boot', { kind: 'boot', device: row.device, epoch: row.epoch });
    for (const offset of row.clockOffsets) add(offset, 'cue-clock', { kind: 'clock', device: row.device });
  };
  for (const subject of MARKERS) {
    for (const row of screening[subject].evidence) visit(row, subject);
  }
  for (const entry of screening.interruptions) {
    for (const row of entry.evidence) visit(row, 'interruption');
  }
  if (screening.assistChannel) {
    for (const row of screening.assistChannel.requestEvidence) visit(row, 'assist-request');
    for (const row of screening.assistChannel.retransmitEvidence) visit(row, 'assist-retransmit');
    for (const row of screening.assistChannel.confirmationEvidence) visit(row, 'assist-confirm');
  }
  for (const span of spans) {
    const fields = { kind: 'clock', device: span.device };
    add(span.startOffset, 'coverage-start', fields);
    add(span.endOffset, 'coverage-end', fields);
  }
  return [...references.values()].sort((a, b) => a.offset - b.offset);
}

function channelChecks(screening) {
  const channel = screening.assistChannel;
  if (!channel) return [];
  const checks = [];
  if (channel.state === 'on-time' || channel.state === 'late') {
    checks.push(check('assist-channel-ready', 'assist', {
      state: channel.state, readyMs: channel.readyMs, token: channel.token,
      retransmits: channel.retransmits
    }, channel.confirmationEvidence.map(row => row.offset)));
  } else if (channel.state === 'pending') {
    checks.push(check('assist-channel-pending', 'assist', { token: channel.token },
      channel.requestEvidence.map(row => row.offset)));
  }
  for (const notice of channel.notices) {
    checks.push(check('assist-channel-notice', 'assist', { code: notice.code, token: notice.token },
      [notice.offset]));
  }
  return checks;
}

export function triage(report, id) {
  const screening = report.screenings.find(row => row.id === id);
  if (!screening) throw new Error(`unknown screening: ${id}`);
  const coveredDevices = new Set([screening.device]);
  if (screening.assistChannel) coveredDevices.add(screening.assistChannel.assistDevice);
  const coverage = clipCoverage(screening, report.reconstruction.coverage);
  const spans = report.reconstruction.coverage.filter(span => coveredDevices.has(span.device) &&
    span.startMs < screening.window.closesMs && span.endMs > screening.window.opensMs);
  const checks = [...timingChecks(screening), ...interruptionChecks(screening),
    ...channelChecks(screening)];
  const diagnostics = report.reconstruction.issues.filter(issue => coveredDevices.has(issue.device));
  if (screening.coverage !== 'complete') {
    checks.unshift(check('coverage-unconfirmed', 'capture', {
      spans: coverage.length,
      deviceIssueCount: diagnostics.length,
      captureIssueCount: report.capture.issueCount
    }));
  }
  for (const notice of screening.notices) {
    checks.push(check('cue-order', 'capture', { code: notice.code }, [notice.offset]));
  }
  return {
    screening: screening.id, device: screening.device, disposition: screening.disposition,
    window: screening.window, coverage, checks, diagnostics,
    evidence: planEvidence(screening, spans)
  };
}
