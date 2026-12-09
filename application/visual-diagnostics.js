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

function shortText(value, max = 300) {
  return String(value ?? '').slice(0, max);
}

function summarizeVisualAttempt(visual, draft, { requests = null, bundle = null, nowMs = Date.now() } = {}) {
  const sourceRequests = Array.isArray(requests)
    ? requests
    : (Array.isArray(draft?.visualRequests) ? draft.visualRequests : []);
  const frames = Array.isArray(bundle?.frames) ? bundle.frames : [];
  const markdown = String(draft?.markdown || '');
  const requestKinds = {};
  for (const request of sourceRequests) {
    const kind = String(request?.kind || 'unspecified');
    requestKinds[kind] = (requestKinds[kind] || 0) + 1;
  }
  const rawAssets = Array.isArray(visual?.assetRecords)
    ? visual.assetRecords
    : (Array.isArray(draft?.visualAssets) ? draft.visualAssets : []);
  const assets = rawAssets.slice(0, 12).map((asset) => ({
    path: shortText(asset?.path, 500),
    assetId: shortText(asset?.assetId, 100),
    source: shortText(asset?.source, 40),
    kind: shortText(asset?.kind, 80),
    evidenceId: shortText(asset?.evidenceId, 160),
    atMs: Number.isInteger(asset?.atMs) ? asset.atMs : null,
  })).filter((asset) => asset.path);
  const embeddedPaths = extractImageEmbedPaths(markdown);

  return {
    atMs: Number.isFinite(nowMs) ? nowMs : null,
    outcome: shortText(visual?.outcome || 'unknown', 60),
    reason: shortText(visual?.reason, 600),
    requestCount: Number.isInteger(visual?.requests) ? visual.requests : sourceRequests.length,
    requestKinds,
    requestsWithProblemId: sourceRequests.filter((request) => Boolean(request?.problemId)).length,
    requestsWithSourceInterval: sourceRequests.filter((request) => Boolean(request?.sourceInterval)).length,
    evidenceFrameCount: frames.length,
    evidenceFrames: frames.slice(0, 12).map((frame) => ({
      evidenceId: shortText(frame?.evidenceId || frame?.id, 160),
      atMs: Number.isInteger(frame?.atMs) ? frame.atMs : null,
      path: shortText(frame?.path, 500),
    })),
    layoutAnalyzedCount: Number.isInteger(visual?.layoutAnalyzedCount) ? visual.layoutAnalyzedCount : null,
    layoutNotes: Array.isArray(visual?.layoutNotes) ? visual.layoutNotes.slice(0, 12).map((item) => shortText(item)) : [],
    plannedFrameCount: Number.isInteger(visual?.plannedFrameCount) ? visual.plannedFrameCount : null,
    candidateCount: Number.isInteger(visual?.candidateCount) ? visual.candidateCount : null,
    planSkipped: Array.isArray(visual?.planSkipped) ? visual.planSkipped.slice(0, 12).map((item) => ({
      evidenceId: shortText(item?.frameEvidenceId || item?.evidenceId, 160),
      atMs: Number.isInteger(item?.atMs) ? item.atMs : null,
      reason: shortText(item?.reason),
    })) : [],
    planReasons: Array.isArray(visual?.planReasons) ? visual.planReasons.slice(0, 12).map((item) => shortText(item)) : [],
    materializeFailures: Array.isArray(visual?.materializeFailures) ? visual.materializeFailures.slice(0, 12).map((item) => ({
      evidenceId: shortText(item?.frameEvidenceId, 160),
      atMs: Number.isInteger(item?.atMs) ? item.atMs : null,
      code: shortText(item?.code, 80),
      reason: shortText(item?.reason),
    })) : [],
    insertedCount: Number.isInteger(visual?.inserted) ? visual.inserted : 0,
    skippedCount: Number.isInteger(visual?.skipped) ? visual.skipped : 0,
    skipReasons: Array.isArray(visual?.skipReasons) ? visual.skipReasons.slice(0, 12).map((item) => shortText(item)) : [],
    unmatchedReasons: Array.isArray(visual?.unmatchedReasons) ? visual.unmatchedReasons.slice(0, 12).map((item) => shortText(item)) : [],
    pendingNote: Boolean(visual?.pendingNote || /待补充图示/.test(markdown)),
    assetCount: assets.length,
    assets,
    draftMarkdownImageEmbedStage: 'visual-bridge-output-before-sanitization',
    draftMarkdownUniqueImagePathCountBeforeSanitization: embeddedPaths.length,
    draftMarkdownImagePathsBeforeSanitization: embeddedPaths.slice(0, 12),
  };
}

function summarizeVisualJobs(jobs, { maxJobs = 20 } = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const relevant = list.filter((job) => job?.visualDiagnostics
    || (Array.isArray(job?.draft?.visualRequests) && job.draft.visualRequests.length)
    || (Array.isArray(job?.evidence?.bundle?.frames) && job.evidence.bundle.frames.length));
  return {
    totalJobs: list.length,
    visualRelevantJobs: relevant.length,
    jobsWithVisualDiagnostics: list.filter((job) => Boolean(job?.visualDiagnostics)).length,
    jobs: relevant.slice(-Math.max(1, maxJobs)).map((job) => ({
      jobId: shortText(job?.jobId, 180),
      status: shortText(job?.status, 40),
      targetPath: shortText(job?.targetPath, 500),
      range: {
        startMs: Number.isInteger(job?.range?.startMs) ? job.range.startMs : null,
        endMs: Number.isInteger(job?.range?.endMs) ? job.range.endMs : null,
      },
      visualDiagnostics: job?.visualDiagnostics || null,
    })),
  };
}

module.exports = { extractImageEmbedPaths, summarizeVisualAttempt, summarizeVisualJobs };