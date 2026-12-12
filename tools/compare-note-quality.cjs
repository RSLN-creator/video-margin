'use strict';

/**
 * Compare two generated notes with the local deterministic quality rubric.
 *
 * This is a measurement tool for real A/B loops. It never calls a model and
 * never edits either note.
 */

const fs = require('node:fs');
const path = require('node:path');
const { evaluateNote } = require('../ai/note-quality-rubric');

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : '';
}

function summarize(file) {
  const markdown = fs.readFileSync(file, 'utf8');
  const result = evaluateNote(markdown);
  const repetition = result.machine.repetition;
  return {
    path: path.resolve(file),
    bytes: Buffer.byteLength(markdown, 'utf8'),
    chars: markdown.length,
    images: {
      total: repetition.imageTotal,
      unique: repetition.imageUnique,
      duplicates: repetition.duplicateImages.length,
    },
    memoryPoints: repetition.memoryPoints,
    memoryPointsPerKilo: repetition.memoryPointsPerKilo,
    duplicateParagraphs: repetition.exactDuplicateParagraphs.length,
    similarParagraphs: repetition.similarParagraphs.length,
    duplicateHeadings: repetition.duplicateHeadings.length,
    violations: result.violations.map((violation) => violation.id),
  };
}

function delta(before, after) {
  return {
    bytes: after.bytes - before.bytes,
    memoryPoints: after.memoryPoints - before.memoryPoints,
    memoryPointsPerKilo: Math.round((after.memoryPointsPerKilo - before.memoryPointsPerKilo) * 10) / 10,
    duplicateParagraphs: after.duplicateParagraphs - before.duplicateParagraphs,
    similarParagraphs: after.similarParagraphs - before.similarParagraphs,
    duplicateHeadings: after.duplicateHeadings - before.duplicateHeadings,
    duplicateImages: after.images.duplicates - before.images.duplicates,
  };
}

const baselinePath = arg('baseline');
const candidatePath = arg('candidate');
if (!baselinePath || !candidatePath) {
  console.error('Usage: node tools/compare-note-quality.cjs --baseline <note.md> --candidate <note.md> [--json]');
  process.exit(2);
}

let baseline;
let candidate;
try {
  baseline = summarize(baselinePath);
  candidate = summarize(candidatePath);
} catch (error) {
  console.error(`读取笔记失败：${error?.message || error}`);
  process.exit(1);
}

const report = {
  baseline,
  candidate,
  delta: delta(baseline, candidate),
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const rows = [
    ['bytes', baseline.bytes, candidate.bytes, report.delta.bytes],
    ['memoryPoints', baseline.memoryPoints, candidate.memoryPoints, report.delta.memoryPoints],
    ['memoryPointsPerKilo', baseline.memoryPointsPerKilo, candidate.memoryPointsPerKilo, report.delta.memoryPointsPerKilo],
    ['similarParagraphs', baseline.similarParagraphs, candidate.similarParagraphs, report.delta.similarParagraphs],
    ['duplicateParagraphs', baseline.duplicateParagraphs, candidate.duplicateParagraphs, report.delta.duplicateParagraphs],
    ['duplicateHeadings', baseline.duplicateHeadings, candidate.duplicateHeadings, report.delta.duplicateHeadings],
    ['duplicateImages', baseline.images.duplicates, candidate.images.duplicates, report.delta.duplicateImages],
  ];
  console.log(`baseline: ${baseline.path}`);
  console.log(`candidate: ${candidate.path}`);
  console.log('metric\tbaseline\tcandidate\tdelta');
  for (const row of rows) console.log(row.join('\t'));
  console.log(`baseline violations: ${baseline.violations.join(', ') || 'none'}`);
  console.log(`candidate violations: ${candidate.violations.join(', ') || 'none'}`);
}
