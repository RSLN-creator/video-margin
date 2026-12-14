'use strict';

const { mergeNoteCallouts } = require('./note-callouts');


const sectionTitle = require('../domain/section-title');


/**
 * Assemble generated Markdown and decide which layer owns section headings.
 *
 * This module merges a NoteDraft into existing note content, preserves section continuity, avoids duplicate
 * headings for the same concept, and renders draft.uncertainClaims as a callout immediately after the segment body.
 *
 * Data flow:
 * - draft.section.action: create a heading for `start`; append only body text for `continue`.
 * - draft.uncertainClaims: uncertainClaimsCallout() renders a review callout after the segment body.
 *
 * Invariants:
 * - Follow mode may append new paragraphs only; it must never rewrite historical body text.
 * - A sectionId may appear only once as a heading.
 * - User-edited paragraphs are protected by NoteLedger hash validation and are outside this module's scope.
 * - The review callout contains only information that needs human inspection; it must not repeat downgrade notes
 *   already explained inline in the body.
 * - This module is independent of Obsidian and uses pure string transformations that can be tested offline.
 */

const { SECTION_ACTION, INLINE_CLAIM_ID_PREFIX } = require('../contracts');

const NOTE_HEADING = '## 随堂笔记';

/** Collapsed callout title used for generated review items. The `-` marker keeps it out of the reading flow by default. */
const UNCERTAIN_CALLOUT_TITLE = '待核实';

/**
 * Render uncertainClaims as an Obsidian callout.
 *
 * Use Markdown rather than a plugin-only panel because notes must remain readable after the plugin is closed,
 * exported, synchronized, or shared. Obsidian renders callouts natively; other Markdown editors can still show
 * the content as a regular quote block.
 *
 * Use the collapsed `[!question]-` form because review items are retrieval metadata, not core lesson content.
 * The heading remains visible and can be expanded when needed without interrupting every section's reading flow.
 *
 * Skip entries with the guard marker prefix: ai/formula-guard has already placed the rewrite explanation inline
 * beside the affected passage. Repeating it in a trailing callout would duplicate the note and lose its exact context.
 */
function uncertainClaimsCallout(claims) {
  const items = (Array.isArray(claims) ? claims : []).filter((c) => {
    if (!c || typeof c !== 'object') return false;
    const text = String(c.claim || '').trim();
    if (!text) return false;
    return !String(c.id || '').startsWith(INLINE_CLAIM_ID_PREFIX);
  });
  if (!items.length) return '';

  const lines = items.map((c) => {
     // Order structured fields by claim, impact, and verification hint. Omit missing fields rather than
     // inserting placeholder values that would make the callout look like a rigid form.
    const bits = [];
    if (String(c.impact || '').trim()) bits.push(`影响：${String(c.impact).trim()}`);
    if (String(c.verificationHint || '').trim()) bits.push(`核对：${String(c.verificationHint).trim()}`);
    const tail = bits.length ? `（${bits.join('；')}）` : '';
    return `> - ${String(c.claim).trim()}${tail}`;
  });

  return [`> [!question]- ${UNCERTAIN_CALLOUT_TITLE}`, ...lines].join('\n');
}

const UNCERTAIN_CALLOUT_LINE = /^>\s*\[!question\]-\s*待核实\s*$/;
const UNCERTAIN_ITEM_LINE = /^>\s*-\s*(.+)$/;

/**
 * Extract plugin-rendered uncertainty items.
 * Only the conventional callout title is recognized; arbitrary user quotes
 * remain part of the protected body.
 */
function uncertainCalloutItems(markdown) {
  const items = [];
  let inCallout = false;
  for (const line of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (UNCERTAIN_CALLOUT_LINE.test(trimmed)) {
      inCallout = true;
      continue;
    }
    if (inCallout) {
      const item = UNCERTAIN_ITEM_LINE.exec(trimmed);
      if (item) {
        items.push(item[1].trim());
        continue;
      }
      if (!trimmed) continue;
      inCallout = false;
    }
  }
  return items;
}

/** Remove only the callout header and its item lines for body-order checks. */
function withoutUncertainCalloutLines(markdown) {
  const kept = [];
  let inCallout = false;
  for (const line of String(markdown || '').replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (UNCERTAIN_CALLOUT_LINE.test(trimmed)) {
      inCallout = true;
      continue;
    }
    if (inCallout && UNCERTAIN_ITEM_LINE.test(trimmed)) continue;
    if (inCallout && !trimmed) continue;
    inCallout = false;
    kept.push(line);
  }
  return kept;
}

/**
 * Find all existing section headings (levels 3–4) under the managed lesson-note section.
 * Real notes may indent headings as list content (for example, `  ### 2.1 ...`), so allow leading whitespace.
 */
function existingSections(markdown) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const out = [];
  const lines = text.split('\n');
  let inSection = false;
  for (const line of lines) {
     // Enter the managed section at its level-two heading and leave when another level-two heading begins.
    const h2 = /^\s*##(?!#)\s+(.+)$/.exec(line);
    if (h2) {
      inSection = h2[1].trim() === '随堂笔记';
      continue;
    }
    if (!inSection) continue;
    const match = /^\s*(#{3,4})\s+(.+)$/.exec(line);
    if (match) out.push({ depth: match[1].length, title: match[2].trim() });
  }
  return out;
}

/** Normalize section titles for comparison by removing numbering, whitespace, and punctuation. */
function titleKey(title) {
  return String(title || '')
    .replace(/^\s*\d+(\.\d+)*[\s.、]*/, '')
    .replace(/[\s，,。.：:；;、\-—()（）]/g, '')
    .toLowerCase();
}

/**
 * Prevent the model from creating a new heading when an existing section already represents the same topic.
 * This deterministic guard catches duplicate-section defects instead of relying on the model to avoid them.
 *
 * Use only three explainable, reproducible checks:
 * 1. Exact equality after title normalization.
 * 2. Continuation suffixes such as `(continued)`: the wording differs, but the title explicitly resumes an existing section.
 * 3. Containment: a sufficiently long short title is fully contained in a longer title, indicating a subtopic.
 *
 * Deliberately do not compare generic shared-word similarity. Two distinct topics may share a phrase such as
 * "Gauss's law"; merging them based on lexical overlap would discard content. Semantic equivalence belongs in
 * the model's section plan (see the sections view in domain/course-context), while deterministic code blocks
 * only obvious duplicates.
 */

/** Suffixes that explicitly indicate continuation of an existing section. */
const CONTINUATION_SUFFIXES = ['续', '续写', '接上', '接续', '续一', '续二', '续上', 'continued'];

/**
 * Remove one recognized continuation suffix from a heading.
 * Return null when no supported continuation suffix is present.
 *
 * Remove only the outermost suffix once, such as `Topic (continued)` or `Topic continued`.
 * Repeated stripping could consume ordinary words such as "continuation".
 */
function stripContinuationSuffix(title) {
  const text = String(title || '').trim();
  if (!text) return null;
  // Parenthesized variants include full-width, ASCII, and square-bracket forms.
  const bracketed = /^(.*?)\s*[（(［[]\s*(?:续|续写|接上|接续|continued)\s*[)）］\]]\s*$/i.exec(text);
  if (bracketed && bracketed[1].trim()) return bracketed[1].trim();
  // Also accept suffixes written directly after the title, with or without a separating space.
  for (const suffix of CONTINUATION_SUFFIXES) {
    if (!suffix) continue;
    if (text.length > suffix.length && text.toLowerCase().endsWith(suffix.toLowerCase())) {
      const head = text.slice(0, text.length - suffix.length).trim();
      if (head) return head;
    }
  }
  return null;
}

/**
 * Obsidian treats only `$...$` and `$$...$$` as math, yet the model still emits
 * `\(...\)` and `\[...\]`, which render as literal backslashes in reading view.
 * This converts them deterministically and leaves fenced code blocks untouched.
 */
function normalizeMathDelimiters(markdown) {
  const text = String(markdown || '');
  if (!text.includes('\\(') && !text.includes('\\[')) return text;
  return text.split(/(```[\s\S]*?```)/g).map((part) => {
    if (part.startsWith('```')) return part;
    return part
      .replace(/\\\[([\s\S]*?)\\\]/g, (_, body) => `$$\n${String(body).trim()}\n$$`)
      .replace(/\\\(([\s\S]*?)\\\)/g, (_, body) => `$${String(body).trim()}$`);
  }).join('');
}

function normalizeSection(draft, { sections = [], currentSectionId = null } = {}) {
  if (draft && typeof draft.markdown === 'string') {
    draft = { ...draft, markdown: normalizeMathDelimiters(draft.markdown) };
  }
  // Use the body as a fallback when the title carries no useful information; repeated prompt revisions did not reliably fix weak generic titles.
  const titled = sectionTitle.improveSectionTitle(draft);
  if (titled.replaced) draft = titled.draft;
  const section = draft.section || {};
  if (section.action !== SECTION_ACTION.START) return draft;

  const key = titleKey(section.title);
  if (!key) return draft;

  const merge = (into, reason) => ({
    ...draft,
    section: { action: SECTION_ACTION.CONTINUE, sectionId: currentSectionId || section.sectionId },
    mergedInto: into,
    mergeReason: reason,
  });

  // 1. Exact match after normalization.
  const exact = sections.find((s) => titleKey(s.title) === key);
  if (exact) return merge(exact.title, 'same-title');

   // The stripped title must also participate in the containment check. Otherwise a continued heading such as
   // "Electric-field Gauss law (continued)" may evade a matching existing parent heading.
  const base = stripContinuationSuffix(section.title);
  const baseKey = base ? titleKey(base) : '';
  if (baseKey) {
    const found = sections.find((s) => titleKey(s.title) === baseKey);
    if (found) return merge(found.title, 'continuation-suffix');
  }

  // 3. Containment. The shorter title must be long enough to avoid broad matches such as a single generic word.
  const MIN_CONTAIN = 4;
  const contained = sections.find((s) => {
    const other = titleKey(s.title);
    if (!other) return false;
     // Check both the full title and the title without its continuation suffix; either containment match is sufficient.
    for (const candidate of [key, baseKey]) {
      if (!candidate || other === candidate) continue;
      if (candidate.length >= MIN_CONTAIN && other.includes(candidate)) return true;
      if (other.length >= MIN_CONTAIN && candidate.includes(other)) return true;
    }
    return false;
  });
  if (contained) return merge(contained.title, 'contained-title');

   // Reusing an existing sectionId also means continue, preventing the same ID from creating a second heading.
  if (currentSectionId && section.sectionId === currentSectionId) {
    return { ...draft, section: { action: SECTION_ACTION.CONTINUE, sectionId: currentSectionId } };
  }
  return draft;
}

/**
 * Keep generated headings inside the managed note section without flattening
 * the model's parent/child hierarchy. Shift the whole heading tree only as far
 * as needed to place its shallowest heading at minimumDepth. Markdown supports
 * at most six heading levels, so deeper levels are clamped to H6.
 */
function demoteManagedHeadings(markdown, minimumDepth = 3) {
  const min = Math.max(3, Math.min(6, Number(minimumDepth) || 3));
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const headings = [];
  let fence = null;

  lines.forEach((line, index) => {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = { marker, length: fenceMatch[1].length };
      else if (fence.marker === marker && fenceMatch[1].length >= fence.length) fence = null;
      return;
    }
    if (fence) return;
    const match = /^(\s{0,3})(#{1,6})(\s+.+)$/.exec(line);
    if (match) headings.push({ index, prefix: match[1], depth: match[2].length, suffix: match[3] });
  });

  if (!headings.length) return lines.join('\n');
  const offset = Math.max(0, min - Math.min(...headings.map((heading) => heading.depth)));
  if (offset === 0) return lines.join('\n');

  for (const heading of headings) {
    const depth = Math.min(6, heading.depth + offset);
    lines[heading.index] = `${heading.prefix}${'#'.repeat(depth)}${heading.suffix}`;
  }
  return lines.join('\n');
}

/**
 * Assemble the text block to insert into the note.
 * @returns {{ text:string, sectionStarted:boolean }}
 */
function assembleBlock(draft, options = {}) {
  const body = demoteManagedHeadings(String(draft.markdown || '').trim());
  if (!body) throw new Error('草稿正文为空，拒绝组装');
  const section = draft.section || {};
  const start = section.action === SECTION_ACTION.START && section.title;
  // Keep the review callout after the segment body so it does not interrupt the explanation.
  const callout = uncertainClaimsCallout(draft.uncertainClaims);
  const suffix = callout ? `\n\n${callout}` : '';

  if (!start) {
    return { text: `${body}${suffix}\n`, sectionStarted: false };
  }
  const depth = Number.isInteger(options.depth) && options.depth >= 3 ? options.depth : 3;
  const hashes = '#'.repeat(Math.min(4, depth));
  // The model may repeat the section title in its body while the assembler also emits
  // section.title. Remove the duplicate first heading and keep the canonical assembler heading.
  const bodyWithoutTitle = body.replace(/^#{1,4}\s+([^\n]+)\n+/, (all, text) =>
    (String(text).trim() === String(section.title).trim() ? '' : all));
  return { text: `${hashes} ${String(section.title).trim()}\n\n${bodyWithoutTitle}${suffix}\n`, sectionStarted: true };
}

/**
 * Merge the new block into the managed lesson-note section.
 * Append to an existing section or create it when absent; never modify the content of existing lines.
 */
function mergeIntoNote(markdown, block, { heading = NOTE_HEADING } = {}) {
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  let start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) {
    const prefix = text.trimEnd();
    const next = prefix ? `${prefix}\n\n${heading}\n\n${block.text}` : `${heading}\n\n${block.text}`;
    return mergeNoteCallouts(`${next.trimEnd()}\n`);
  }

  const depth = (/^#+/.exec(heading)?.[0].length) || 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s/.exec(lines[i]);
    if (match && match[1].length <= depth) { end = i; break; }
  }

  const head = lines.slice(0, end);
  const tailArr = lines.slice(end);
   // Trim trailing blank lines and append with exactly one blank-line separator.
  while (head.length > start + 1 && !head[head.length - 1].trim()) head.pop();
  // When the new block repeats a heading that an existing section already uses, drop that heading
  // line: the content stays, but no second same-named section appears. Otherwise the next assembly
  // rejects the whole segment for a duplicate section title (measured: a repeated section blocked twice).
  // Use titleKey(), the same normalization validateAssembly() applies. Comparing raw lowercased text here
  // let a heading pass this filter and then fail assembly validation, which discards the whole segment
  // (measured: a 197 s gap that never reached the note).
  const seenTitles = new Set();
  for (const line of head) {
    const m = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (m) {
      const key = titleKey(m[2]);
      if (key) seenTitles.add(key);
    }
  }
  const blockLines = block.text.trimEnd().split('\n');
  let fence = null;
  const deduped = [];
  for (const line of blockLines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      deduped.push(line);
      continue;
    }
    if (!fence) {
      const m = /^(#{1,6})\s+(.+)$/.exec(line.trim());
      if (m) {
        const key = titleKey(m[2]);
        if (key && seenTitles.has(key)) continue;
        if (key) seenTitles.add(key);
      }
    }
    deduped.push(line);
  }
  const merged = [...head, '', deduped.join('\n')];
  const tail = tailArr.length ? ['', ...tailArr] : [''];
  return mergeNoteCallouts([...merged, ...tail].join('\n'));
}

/**
 * Validate the assembled result.
 * Reject duplicate section headings or a reduction in the number of existing sections.
 * Any failure rejects the entire batch rather than writing a partial result.
 */
/**
 * Collapse repeated level-3+ headings within the same top-level (##) scope.
 * The first heading stays in place, later copies are removed, and all body
 * content beneath them remains in reading order. Empty subheadings are dropped.
 */
function collapseDuplicateHeadings(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const scopes = [];
  const newScope = () => ({ prefix: [], sections: [], byKey: new Map(), current: null });
  let scope = newScope();
  let fence = null;
  const append = (line) => {
    if (scope.current) scope.current.body.push(line);
    else scope.prefix.push(line);
  };
  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      append(line);
      continue;
    }
    if (!fence) {
      const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line.trim());
      if (heading) {
        const level = heading[1].length;
        const key = titleKey(heading[2]);
        if (level <= 2) {
          scopes.push(scope);
          scope = newScope();
          scope.prefix.push(line);
          continue;
        }
        if (level === 3) {
          let section = key ? scope.byKey.get(key) : null;
          if (!section) {
            section = { heading: line, body: [] };
            if (key) scope.byKey.set(key, section);
            scope.sections.push(section);
          }
          scope.current = section;
          continue;
        }
      }
    }
    append(line);
  }
  scopes.push(scope);
  const output = [];
  for (const item of scopes) {
    const prefix = item.prefix.slice();
    while (prefix.length && !prefix[prefix.length - 1].trim()) prefix.pop();
    if (prefix.length) output.push(...prefix);
    for (const section of item.sections) {
      const body = section.body.slice();
      while (body.length && !body[0].trim()) body.shift();
      while (body.length && !body[body.length - 1].trim()) body.pop();
      if (!body.some((line) => line.trim())) continue;
      if (output.length) output.push('');
      output.push(section.heading, '');
      output.push(...body);
    }
  }
  return `${output.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

function validateAssembly(before, after) {
  const beforeSections = existingSections(before);
  const afterSections = existingSections(after);
  const beforeKeys = beforeSections.map((s) => titleKey(s.title));
  const afterKeys = afterSections.map((s) => titleKey(s.title));
  const normalizedBefore = collapseDuplicateHeadings(before);
  const baselineKeys = existingSections(normalizedBefore).map((s) => titleKey(s.title));

  if (afterKeys.length < baselineKeys.length) {
  // Consolidate review callouts across the full note; real-vault runs accumulated 26–39 blocks when handled per segment.
    return { ok: false, reason: '章节数量减少，疑似覆盖历史正文' };
  }
  const countKeys = (keys) => {
    const counts = new Map();
    for (const key of keys) if (key) counts.set(key, (counts.get(key) || 0) + 1);
    return counts;
  };
  const beforeCounts = countKeys(beforeKeys);
  const afterCounts = countKeys(afterKeys);
  for (const [key, count] of afterCounts) {
    if (count <= 1) continue;
    const prior = beforeCounts.get(key) || 0;
    // Legacy notes may already contain duplicate headings. Never let that corruption
    // reject every future append; still reject any duplicate introduced by this batch.
    if (count > Math.max(1, prior)) return { ok: false, reason: `章节标题重复：${key}` };
  }
   // Preserve every unique historical section and keep their original order.
  // Duplicate legacy headings may be collapsed into their first occurrence.
  let cursor = 0;
  for (const key of new Set(baselineKeys)) {
    const found = afterKeys.indexOf(key, cursor);
    if (found < 0) return { ok: false, reason: `历史章节丢失：${key}` };
    cursor = found + 1;
  }
   // Existing lines must remain unchanged and appear in the same order in the result.
  const beforeLines = withoutUncertainCalloutLines(normalizedBefore).filter((l) => l.trim());
  const afterLines = withoutUncertainCalloutLines(after).filter((l) => l.trim());
  let index = 0;
  for (const line of afterLines) {
    if (index < beforeLines.length && line === beforeLines[index]) index += 1;
  }
  if (index < beforeLines.length) {
    return { ok: false, reason: '既有正文行被改动或删除' };
  }

   // Moving callouts is allowed; losing an uncertainty claim is not.
  const afterItems = new Set(uncertainCalloutItems(after));
  for (const item of new Set(uncertainCalloutItems(before))) {
    if (!afterItems.has(item)) return { ok: false, reason: '既有待核实条目被删除或改写' };
  }
  return { ok: true };
}

module.exports = {
  NOTE_HEADING,
  UNCERTAIN_CALLOUT_TITLE,
  uncertainClaimsCallout,
  existingSections,
  titleKey,
  stripContinuationSuffix,
  CONTINUATION_SUFFIXES,
  demoteManagedHeadings,
  normalizeSection,
  normalizeMathDelimiters,
  assembleBlock,
  mergeIntoNote,
  collapseDuplicateHeadings,
  uncertainCalloutItems,
  withoutUncertainCalloutLines,
  validateAssembly,
};
