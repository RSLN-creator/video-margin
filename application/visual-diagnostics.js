'use strict';

const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;

function extractImageEmbedPaths(markdown) {
  const text = String(markdown || '');
  const found = [];
  const wiki = /!\[\[([^\]]+)\]\]/g;
  const markdownImage = /!\[[^\]]*\]\(([^)]+)\)/g;
  for (const match of text.matchAll(wiki)) {
    const target = String(match[1] || '').split('|', 1)[0].trim();
    if (IMAGE_FILE.test(target)) found.push(target);
  }
  for (const match of text.matchAll(markdownImage)) {
    const target = String(match[1] || '').trim().replace(/^<|>$/g, '');
    if (IMAGE_FILE.test(target)) found.push(target);
  }
  return [...new Set(found)];
}

function redactDiagnosticText(value, max = 300) {
  return String(value ?? '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|key|token|secret)[-_][A-Za-z0-9_-]{12,}\b/gi, '[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|key|signature|sig|auth|access_token)=)[^&#\s]+/gi, '$1[REDACTED]')
    .slice(0, max);
}

function redactImagePath(value) {
  const path = String(value ?? '').trim();
  if (!path) return '';
  if (path.startsWith('http://') || path.startsWith('https://')) return '[REDACTED_EXTERNAL_PATH]';
  const normalized = path.split(String.fromCharCode(92)).join('/');
  const windowsAbsolute = /^[A-Za-z]:/.test(normalized) && normalized[2] === '/';
  if (normalized.startsWith('/') || windowsAbsolute || normalized.split('/').includes('..')) {
    return '[REDACTED_UNSAFE_PATH]';
  }
  return redactDiagnosticText(path, 300);
}

function summarizeVisualAttempt(visual, draft, { requests = null, bundle = null, nowMs = Date.now() } = {}) {
  const sourceRequests = Array.isArray(requests)
    ? requests
    : (Array.isArray(draft?.visualRequests) ? draft.visualRequests : []);
  const frames = Array.isArray(bundle?.frames) ? bundle.frames : [];
  const markdown = String(draft?.markdown || '');
  const requestKinds = Object.create(null);
  for (const request of sourceRequests) {
    const kind = redactDiagnosticText(request?.kind || 'unspecified', 40);
    requestKinds[kind] = (requestKinds[kind] || 0) + 1;
  }
  const rawAssets = Array.isArray(visual?.assetRecords)
    ? visual.assetRecords
    : (Array.isArray(draft?.visualAssets) ? draft.visualAssets : []);
  const assets = rawAssets.slice(0, 12).map((asset) => ({
    path: redactImagePath(asset?.path),
    assetId: redactDiagnosticText(asset?.assetId, 100),
    source: redactDiagnosticText(asset?.source, 40),
    kind: redactDiagnosticText(asset?.kind, 60),
    evidenceId: redactDiagnosticText(asset?.evidenceId, 120),
    atMs: Number.isInteger(asset?.atMs) ? asset.atMs : null,
  })).filter((asset) => asset.path);
  const embeddedPaths = extractImageEmbedPaths(markdown).slice(0, 12).map(redactImagePath);

  return {
    atMs: Number.isFinite(visual?.atMs) ? visual.atMs : (Number.isFinite(nowMs) ? nowMs : null),
    outcome: redactDiagnosticText(visual?.outcome || 'unknown', 60),
    reason: redactDiagnosticText(visual?.reason, 300),
    requestCount: Number.isInteger(visual?.requests) ? visual.requests : sourceRequests.length,
    requestKinds,
    requestsWithProblemId: sourceRequests.filter((request) => Boolean(request?.problemId)).length,
    requestsWithSourceInterval: sourceRequests.filter((request) => Boolean(request?.sourceInterval)).length,
    evidenceFrameCount: frames.length,
    evidenceFrames: frames.slice(0, 12).map((frame) => ({
      evidenceId: redactDiagnosticText(frame?.evidenceId || frame?.id, 120),
      atMs: Number.isInteger(frame?.atMs) ? frame.atMs : null,
      path: redactImagePath(frame?.path),
    })),
    layoutAnalyzedCount: Number.isInteger(visual?.layoutAnalyzedCount) ? visual.layoutAnalyzedCount : null,
    layoutNotes: Array.isArray(visual?.layoutNotes) ? visual.layoutNotes.slice(0, 12).map((item) => redactDiagnosticText(item)) : [],
    plannedFrameCount: Number.isInteger(visual?.plannedFrameCount) ? visual.plannedFrameCount : null,
    candidateCount: Number.isInteger(visual?.candidateCount) ? visual.candidateCount : null,
    planSkipped: Array.isArray(visual?.planSkipped) ? visual.planSkipped.slice(0, 12).map((item) => ({
      evidenceId: redactDiagnosticText(item?.frameEvidenceId || item?.evidenceId, 120),
      atMs: Number.isInteger(item?.atMs) ? item.atMs : null,
      reason: redactDiagnosticText(item?.reason),
    })) : [],
    planReasons: Array.isArray(visual?.planReasons) ? visual.planReasons.slice(0, 12).map((item) => redactDiagnosticText(item)) : [],
    materializeFailures: Array.isArray(visual?.materializeFailures) ? visual.materializeFailures.slice(0, 12).map((item) => ({
      evidenceId: redactDiagnosticText(item?.frameEvidenceId, 120),
      atMs: Number.isInteger(item?.atMs) ? item.atMs : null,
      code: redactDiagnosticText(item?.code, 60),
      reason: redactDiagnosticText(item?.reason),
    })) : [],
    insertedCount: Number.isInteger(visual?.inserted) ? visual.inserted : 0,
    skippedCount: Number.isInteger(visual?.skipped) ? visual.skipped : 0,
    skipReasons: Array.isArray(visual?.skipReasons) ? visual.skipReasons.slice(0, 12).map((item) => redactDiagnosticText(item)) : [],
    unmatchedReasons: Array.isArray(visual?.unmatchedReasons) ? visual.unmatchedReasons.slice(0, 12).map((item) => redactDiagnosticText(item)) : [],
    pendingNote: Boolean(visual?.pendingNote || /待补充图示/.test(markdown)),
    assetCount: assets.length,
    assets,
    draftMarkdownImageEmbedStage: 'visual-bridge-output-before-sanitization',
    draftMarkdownUniqueImagePathCountBeforeSanitization: embeddedPaths.length,
    draftMarkdownImagePathsBeforeSanitization: embeddedPaths,
  };
}

function summarizeVisualJobs(jobs, { maxJobs = 20 } = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const limit = Number.isFinite(maxJobs) && Number.isInteger(maxJobs) ? Math.max(1, Math.min(50, maxJobs)) : 20;
  const relevant = list.filter((job) => job?.visualDiagnostics
    || (Array.isArray(job?.draft?.visualRequests) && job.draft.visualRequests.length)
    || (Array.isArray(job?.evidence?.bundle?.frames) && job.evidence.bundle.frames.length));
  return {
    totalJobs: list.length,
    visualRelevantJobs: relevant.length,
    jobsWithVisualDiagnostics: list.filter((job) => Boolean(job?.visualDiagnostics)).length,
    jobs: relevant.slice(-limit).map((job) => ({
      jobId: redactDiagnosticText(job?.jobId, 120),
      status: redactDiagnosticText(job?.status, 40),
      // Omit targetPath: debug exports are user-shareable and the vault's private
      // note names are not required to diagnose visual pipeline stages.
      range: {
        startMs: Number.isInteger(job?.range?.startMs) ? job.range.startMs : null,
        endMs: Number.isInteger(job?.range?.endMs) ? job.range.endMs : null,
      },
      // The persisted object was sanitized at creation; preserve its later stage snapshots.
      visualDiagnostics: job?.visualDiagnostics || null,
    })),
  };
}

module.exports = {
  extractImageEmbedPaths,
  redactDiagnosticText,
  redactImagePath,
  summarizeVisualAttempt,
  summarizeVisualJobs,
};
