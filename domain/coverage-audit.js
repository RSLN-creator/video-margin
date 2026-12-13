'use strict';

/**
 * @role Read-only reconciliation: verify whether segments marked as covered by the coverage ledger still exist in the note body.
 * @flow Coverage records + jobs + note Markdown → `rows{present|missing|unknown}` → explicit user-initiated clearing in the UI.
 * @invariant Never delete records here. `missing` means only that the normalized draft text cannot be found as a substring of the note body.
 *   The note may contain user edits, so clearing requires explicit user confirmation.
 * @boundary Pure module; no dependency on Obsidian, the DOM, or the network.
 */

const MIN_MATCH_CHARS = 12;
const HIGH_CONFIDENCE_CHARS = 24;

/**
 * Remove image embeds, image syntax, and all whitespace before comparing substrings.
 * Preserve formulas, punctuation, and body wording; they are the evidence used to determine whether the segment is still present.
 */
function normalizeForCoverage(text) {
  let value = String(text || '').replace(/\r\n/g, '\n');
  value = value.replace(/!\[\[[^\]]*\]\]/g, '');
  value = value.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  value = value.replace(/[ \t]+/g, ' ');
  return value.replace(/\s+/g, '');
}

function recordMatchesTarget(record, targetPath) {
  if (!targetPath) return true;
  return String(record?.key || '').endsWith(`::${targetPath}`);
}

function groupByJob(records) {
  const groups = new Map();
  for (const record of records) {
    const jobId = String(record?.jobId || '');
    if (!jobId) continue;
    if (!groups.has(jobId)) groups.set(jobId, []);
    groups.get(jobId).push(record);
  }
  return groups;
}

function rangeOf(records) {
  const starts = records.map((record) => Number(record.startMs)).filter(Number.isFinite);
  const ends = records.map((record) => Number(record.endMs)).filter(Number.isFinite);
  if (!starts.length || !ends.length) return null;
  return { startMs: Math.min(...starts), endMs: Math.max(...ends) };
}

/**
 * @role Reconcile each coverage record against its corresponding job for one note.
 * @input Each job must include `job.draft.markdown`. Mark jobs without a draft as `unknown`; do not guess.
 * @output Sort rows in `missing` → `unknown` → `present` order. `missingJobIds` supports explicit user-confirmed clearing.
 */
function auditCoverage({ records = [], jobs = [], noteMarkdown = '', targetPath = '' } = {}) {
  const jobMap = new Map((Array.isArray(jobs) ? jobs : []).map((job) => [String(job?.jobId || ''), job]));
  const selected = (Array.isArray(records) ? records : []).filter((record) => recordMatchesTarget(record, targetPath));
  const noteNorm = normalizeForCoverage(noteMarkdown);
  const rows = [];

  for (const [jobId, jobRecords] of groupByJob(selected)) {
    const job = jobMap.get(jobId);
    const draft = String(job?.draft?.markdown || '');
    const draftNorm = normalizeForCoverage(draft);
    let status = 'unknown';
    let reason = '找不到任务草稿，无法核对';

    if (!draftNorm) {
      status = 'unknown';
    } else if (draftNorm.length < MIN_MATCH_CHARS) {
      status = 'unknown';
      reason = '草稿过短，无法可靠判断是否仍在正文';
    } else if (noteNorm.includes(draftNorm)) {
      status = 'present';
      reason = '正文中存在该段草稿';
    } else {
      status = 'missing';
      reason = draftNorm.length < HIGH_CONFIDENCE_CHARS
        ? '正文中找不到该段短草稿；可能是被重置或改写，需人工确认（低置信度）'
        : '正文中找不到该段草稿；可能被删除、重置或被用户改写';
    }

    rows.push({
      jobId,
      status,
      reason,
      confidence: draftNorm.length >= HIGH_CONFIDENCE_CHARS ? 'high' : 'low',
      range: rangeOf(jobRecords),
      records: jobRecords.length,
      draftChars: draft.length,
      targetPath: String(job?.targetPath || ''),
      promptVersion: job?.promptVersion || null,
    });
  }

  const rank = { missing: 0, unknown: 1, present: 2 };
  rows.sort((a, b) => rank[a.status] - rank[b.status]
    || (a.range?.startMs ?? Number.MAX_SAFE_INTEGER) - (b.range?.startMs ?? Number.MAX_SAFE_INTEGER)
    || a.jobId.localeCompare(b.jobId));

  const missingJobIds = rows.filter((row) => row.status === 'missing').map((row) => row.jobId);
  return {
    rows,
    summary: {
      jobs: rows.length,
      records: selected.length,
      present: rows.filter((row) => row.status === 'present').length,
      missing: rows.filter((row) => row.status === 'missing').length,
      unknown: rows.filter((row) => row.status === 'unknown').length,
      missingJobIds,
    },
  };
}

module.exports = {
  MIN_MATCH_CHARS,
  HIGH_CONFIDENCE_CHARS,
  normalizeForCoverage,
  recordMatchesTarget,
  auditCoverage,
};
