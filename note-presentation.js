'use strict';
const { fenceMask, scanBlocks, RE_HEAD_BOLD, NOTE_HEADING } = require('./logic');

function toggleTimelineMarkers(raw, heading = NOTE_HEADING, visible = true) {
  const source = String(raw ?? '');
  const lines = source.split(/\r?\n/);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const fence = fenceMask(lines);
  const depth = /^#+/.exec(heading)?.[0].length || 2;
  const start = lines.findIndex((line, index) => !fence[index] && line.trimEnd() === heading);
  if (start < 0) return source;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (fence[i]) continue;
    const h = /^(#{1,6})\s/.exec(lines[i]);
    if (h && h[1].length <= depth) { end = i; break; }
  }
  const blocks = scanBlocks(source, { includeFencedBody: true }).blocks;
  const next = lines.slice();
  for (const block of blocks.slice().reverse()) {
    if (block.start <= start || block.start >= end || !block.managed) continue;
    const header = next[block.start];
    if (visible) next[block.start] = header.replace(/(?:\s+)?<!-- vm-preview-hidden -->/g, '');
    else if (!header.includes('<!-- vm-preview-hidden -->')) next[block.start] = `${header} <!-- vm-preview-hidden -->`;
  }
  return next.join(eol);
}

module.exports = { toggleTimelineMarkers };
