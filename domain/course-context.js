'use strict';

/**
 * @role Maintain the rebuildable course concept/formula/example context.
 * @flow Evidence-checked delta → context index → token-bounded prompt view.
 * @invariant Markdown is source of truth; reject deltas without evidence refs.
 * @boundary Pure module: no Obsidian, DOM, network or note writes.
 */

const { requireNonEmptyString } = require('../contracts');
const { createHash } = require('node:crypto');

/** Character budgets for each item type prevent the context index from growing without bound. */
const DEFAULT_LIMITS = Object.freeze({
  concepts: 80,
  formulas: 60,
  examples: 40,
  conclusions: 40,
  recentSegments: 5,
  maxChars: 2400,
  // Budget for recent note body. Too much can crowd out current evidence; too little hides what has already been explained.
  // About 1,200 characters cover two or three paragraphs without outweighing the current evidence.
  recentBodyChars: 1200,
  // The section list contains titles only; the 12 most recent sections usually cover a video's active chapter range.
  // Keep enough titles to identify which section should be continued, often by looking back at the previous few headings.
  sectionListMax: 12,
});

function emptyContext() {
  return {
    currentSectionId: null,
    currentSectionTitle: null,
    currentConceptId: null,
    currentSectionPath: [],
    concepts: [],
    formulas: [],
    examples: [],
    conclusions: [],
    recentSegments: [],
  };
}

const keyOf = (name) => String(name || '').replace(/\s+/g, '').toLowerCase();

/** Stable section ID for Markdown-rebuilt records; empty paths remain unclassified. */
function rebuiltSectionId(sectionPath) {
  const parts = Array.isArray(sectionPath) ? sectionPath.map((part) => String(part || '').trim()).filter(Boolean) : [];
  if (!parts.length) return '';
  const digest = createHash('sha256').update(parts.map(keyOf).join('/')).digest('hex').slice(0, 12);
  return 'sec-rebuilt-' + digest;
}

/**
 * Stable identity for entities rebuilt from the Markdown source of truth.
 * Includes the owning course and chapter path so inserting earlier content
 * cannot renumber existing concepts/formulas/examples or collide across courses.
 */
function rebuiltEntityId(kind, courseId, sectionPath, identity) {
  const sections = Array.isArray(sectionPath) ? sectionPath.map(keyOf).join('/') : '';
  const digest = createHash('sha256')
    .update([kind, courseId, sections, keyOf(identity)].join('\u0000'))
    .digest('hex')
    .slice(0, 16);
  return `${kind}-rebuilt-${digest}`;
}

/**
 * Resolve only explicit parent names that identify exactly one concept in this course.
 * Duplicate names across chapters remain unlinked rather than guessing the intended parent.
 */
function resolveParentConceptIds(context) {
  const concepts = Array.isArray(context?.concepts) ? context.concepts : [];
  const dependents = [
    ...concepts,
    ...(Array.isArray(context?.formulas) ? context.formulas : []),
    ...(Array.isArray(context?.examples) ? context.examples : []),
  ];
  for (const item of dependents) {
    const parentName = keyOf(item.parentConceptName);
    if (!parentName || parentName === keyOf(item.name || '')) {
      item.parentConceptId = '';
      continue;
    }
    const matches = concepts.filter((concept) => keyOf(concept.name) === parentName
      && concept.conceptId !== item.conceptId);
    item.parentConceptId = matches.length === 1 ? String(matches[0].conceptId || '') : '';
  }
}

/**
 * @role Infer a conservative parent name from existing concept names.
 * @accept Prefix + separator; choose one longest candidate, then resolve uniquely.
 * @reject Semantic/order guesses; ambiguous or unresolved parents remain empty.
 */
function linkParentConceptNames(context) {
  const concepts = Array.isArray(context?.concepts) ? context.concepts : [];
  if (concepts.length < 2) return;
  const separators = /^[\s的与之和及或、·—\-_:：]/;

  for (const child of concepts) {
    if (child.parentConceptName) continue;
    const childName = String(child.name || '').trim();
    if (!childName) continue;

    // Candidate parent: the child's name starts with the parent name followed by a recognized separator, not an arbitrary character.
    const candidates = concepts.filter((parent) => {
      if (parent === child) return false;
      const parentName = String(parent.name || '').trim();
      if (!parentName || parentName.length >= childName.length) return false;
      if (!childName.startsWith(parentName)) return false;
      return separators.test(childName.slice(parentName.length));
    });

    // Prefer the longest match; for example, 
    if (!candidates.length) continue;
    const longest = candidates.reduce((a, b) => (String(b.name).length > String(a.name).length ? b : a));
    const sameLength = candidates.filter((c) => String(c.name).length === String(longest.name).length);
    if (sameLength.length !== 1) continue;
    // Identical names in different sections make resolveParentConceptIds ambiguous; leave the parent unset and let it enforce uniqueness.
    // Pass duplicate parent IDs through to the resolver, which enforces uniqueness.
    child.parentConceptName = String(longest.name);
  }
}

function mergeUnitMetadata(found, delta, segmentId) {  const refs = Array.isArray(delta.evidenceRefs) ? delta.evidenceRefs : [];
  found.evidenceRefs = [...new Set([...(found.evidenceRefs || []), ...refs])];
  found.lastSeen = segmentId;
  if (Number.isInteger(delta.atMs) && delta.atMs >= 0) {
    if (!Number.isInteger(found.firstSeenMs)) found.firstSeenMs = delta.atMs;
    found.lastSeenMs = Math.max(Number(found.lastSeenMs) || 0, delta.atMs);
  }
  if (Array.isArray(delta.sectionPath) && delta.sectionPath.length) found.sectionPath = delta.sectionPath.slice();
  if (delta.sectionId) found.sectionId = String(delta.sectionId).trim();
  if (delta.parentConceptName) found.parentConceptName = String(delta.parentConceptName).trim();
  const images = Array.isArray(delta.imagePaths) ? delta.imagePaths : (delta.imagePath ? [delta.imagePath] : []);
  found.imagePaths = [...new Set([...(found.imagePaths || []), ...images.filter(Boolean)])];
}

/** Same concept in different chapters is a different learning context. */
function upsertConcept(context, delta, segmentId) {
  if (!delta || !delta.name) return null;
  const sectionPath = Array.isArray(delta.sectionPath) ? delta.sectionPath : context.currentSectionPath;
  const key = keyOf(delta.name) + ':' + sectionPath.map(keyOf).join('/');
  const found = context.concepts.find((c) => keyOf(c.name) + ':' + (c.sectionPath || []).map(keyOf).join('/') === key);
  if (found) {
    mergeUnitMetadata(found, { ...delta, sectionPath }, segmentId);
    if (delta.definitionSummary) found.definitionSummary = String(delta.definitionSummary).trim().slice(0, 200);
    if (delta.conditions) found.conditions = String(delta.conditions).trim().slice(0, 200);
    return found.conceptId;
  }
  if (context.concepts.length >= DEFAULT_LIMITS.concepts) return null;
  const conceptId = 'concept-' + (context.concepts.length + 1);
  context.concepts.push({
    conceptId,
    name: String(delta.name).trim(),
    definitionSummary: String(delta.definitionSummary || '').trim().slice(0, 200),
    conditions: String(delta.conditions || '').trim().slice(0, 200),
    sectionPath: sectionPath.slice(),
    sectionId: String(delta.sectionId || '').trim(),
    parentConceptName: String(delta.parentConceptName || '').trim(),
    parentConceptId: '',
    evidenceRefs: [...(delta.evidenceRefs || [])],
    imagePaths: [...new Set([...(delta.imagePaths || []), ...(delta.imagePath ? [delta.imagePath] : [])])],
    firstSeen: segmentId,
    lastSeen: segmentId,
    firstSeenMs: Number.isInteger(delta.atMs) ? delta.atMs : null,
    lastSeenMs: Number.isInteger(delta.atMs) ? delta.atMs : null,
  });
  return conceptId;
}


/** Deduplicate formulas by normalized expression; identical expressions merge their applicability conditions. */
function upsertFormula(context, delta, segmentId) {
  if (!delta || !delta.expression) return null;
  const sectionPath = Array.isArray(delta.sectionPath) ? delta.sectionPath : context.currentSectionPath;
  const key = keyOf(delta.expression) + ':' + sectionPath.map(keyOf).join('/');
  const found = context.formulas.find((f) => keyOf(f.expression) + ':' + (f.sectionPath || []).map(keyOf).join('/') === key);
  if (found) {
    if (delta.conditions) {
      const merged = [found.conditions, String(delta.conditions).trim()].filter(Boolean).join('；');
      found.conditions = merged.slice(0, 240);
    }
    mergeUnitMetadata(found, { ...delta, sectionPath }, segmentId);
    if (delta.symbols) found.symbols = String(delta.symbols).trim().slice(0, 200);
    return found.formulaId;
  }
  if (context.formulas.length >= DEFAULT_LIMITS.formulas) return null;
  const formulaId = `formula-${context.formulas.length + 1}`;
  context.formulas.push({
    formulaId,
    expression: String(delta.expression).trim().slice(0, 200),
    conditions: String(delta.conditions || '').trim().slice(0, 240),
    symbols: String(delta.symbols || '').trim().slice(0, 200),
    sectionPath: sectionPath.slice(),
    sectionId: String(delta.sectionId || '').trim(),
    parentConceptName: String(delta.parentConceptName || '').trim(),
    parentConceptId: '',
    evidenceRefs: [...(delta.evidenceRefs || [])],
    imagePaths: [...new Set([...(delta.imagePaths || []), ...(delta.imagePath ? [delta.imagePath] : [])])],
    firstSeen: segmentId,
    lastSeen: segmentId,
    firstSeenMs: Number.isInteger(delta.atMs) ? delta.atMs : null,
    lastSeenMs: Number.isInteger(delta.atMs) ? delta.atMs : null,
  });
  return formulaId;
}

/**
 * Worked examples may continue across segments. A delta for an existing exampleId
 * updates currentStep instead of creating a second example entry.
 */
function upsertExample(context, delta, segmentId) {
  if (!delta || (!delta.questionSummary && !delta.exampleId)) return null;
  const sectionPath = Array.isArray(delta.sectionPath) ? delta.sectionPath : context.currentSectionPath;
  const questionKey = keyOf(delta.questionSummary);
  const found = context.examples.find((e) => (delta.exampleId && e.exampleId === delta.exampleId)
    || (!delta.exampleId && questionKey && keyOf(e.questionSummary) === questionKey
      && (e.sectionPath || []).map(keyOf).join('/') === sectionPath.map(keyOf).join('/')));
  if (found) {
    if (delta.currentStep) found.currentStep = String(delta.currentStep).trim().slice(-800);
    if (delta.status) found.status = delta.status;
    mergeUnitMetadata(found, { ...delta, sectionPath }, segmentId);
    return found.exampleId;
  }
  if (context.examples.length >= DEFAULT_LIMITS.examples) return null;
  const exampleId = delta.exampleId || ('example-' + (context.examples.length + 1));
  context.examples.push({
    exampleId,
    questionSummary: String(delta.questionSummary || '').trim().slice(0, 200),
    currentStep: String(delta.currentStep || '').trim().slice(0, 800),
    status: delta.status === 'completed' ? 'completed' : 'open',
    sectionPath: sectionPath.slice(),
    sectionId: String(delta.sectionId || '').trim(),
    parentConceptName: String(delta.parentConceptName || '').trim(),
    parentConceptId: '',
    evidenceRefs: [...(delta.evidenceRefs || [])],
    imagePaths: [...new Set([...(delta.imagePaths || []), ...(delta.imagePath ? [delta.imagePath] : [])])],
    firstSeen: segmentId,
    lastSeen: segmentId,
    firstSeenMs: Number.isInteger(delta.atMs) ? delta.atMs : null,
    lastSeenMs: Number.isInteger(delta.atMs) ? delta.atMs : null,
  });
  return exampleId;
}

/**
 * @role Validate and merge one model delta; mutates context.
 * @input segment ID, allowed evidence refs, section state and optional visual assets.
 * @invariant Require evidence refs; when allowlisted, every ref must belong to the set.
 * @output Applied flag, field-level rejections and created entity IDs.
 */
function applyDelta(context, delta, options = {}) {
  const rejected = [];
  const ids = { concepts: [], formulas: [], examples: [] };
  if (!delta || typeof delta !== 'object') return { applied: false, rejected: [{ field: 'contextDelta', reason: 'MISSING' }], ids };

  const allowed = options.allowedEvidenceRefs instanceof Set ? options.allowedEvidenceRefs : null;
  const segmentId = options.segmentId || 'unknown';
  const evidenceAtMs = options.evidenceAtMs && typeof options.evidenceAtMs === 'object' ? options.evidenceAtMs : {};
  const visualAssets = Array.isArray(options.visualAssets) ? options.visualAssets : [];
  const fallbackAtMs = Number.isInteger(options.atMs) && options.atMs >= 0 ? options.atMs : null;
  const section = options.section;

  if (section && section.action === 'start' && section.title) {
    context.currentSectionPath = [String(section.title).trim()];
  } else if (!Array.isArray(context.currentSectionPath)) {
    context.currentSectionPath = [];
  }
  const sectionPath = Array.isArray(options.sectionPath) && options.sectionPath.length
    ? options.sectionPath.filter(Boolean)
    : context.currentSectionPath.slice();
  const activeSectionId = String(section?.sectionId || context.currentSectionId || '').trim();

  const timestampFor = (entry) => {
    const times = (Array.isArray(entry?.evidenceRefs) ? entry.evidenceRefs : [])
      .map((ref) => evidenceAtMs[ref])
      .filter((value) => Number.isInteger(value) && value >= 0);
    return times.length ? Math.min(...times) : fallbackAtMs;
  };
  const imagesFor = (entry) => {
    const refs = new Set(Array.isArray(entry?.evidenceRefs) ? entry.evidenceRefs : []);
    const name = keyOf(entry?.name || entry?.expression || entry?.questionSummary || '');
    return visualAssets
      .filter((asset) => asset && typeof asset.path === 'string' && asset.path
        && ((Array.isArray(asset.sourceEvidenceRefs) && asset.sourceEvidenceRefs.some((ref) => refs.has(ref)))
          || (asset.evidenceId && refs.has(asset.evidenceId))
          || (asset.relatedTopic && keyOf(asset.relatedTopic) === name)))
      .map((asset) => asset.path)
      .filter((path, index, all) => all.indexOf(path) === index);
  };

  const knownConcepts = new Set(context.concepts.map((item) => keyOf(item.name)));
  for (const item of Array.isArray(delta.concepts) ? delta.concepts : []) {
    if (item?.name) knownConcepts.add(keyOf(item.name));
  }
  const decorate = (entry) => {
    const parent = String(entry?.parentConceptName || '').trim();
    return {
      ...entry,
      sectionPath: sectionPath.slice(),
      sectionId: activeSectionId,
      parentConceptName: parent && knownConcepts.has(keyOf(parent)) && keyOf(parent) !== keyOf(entry.name || '') ? parent : '',
      atMs: timestampFor(entry),
      imagePaths: imagesFor(entry),
    };
  };

  /** Evidence refs must all belong to this committed bundle. */
  const guard = (entry, field) => {
    const refs = Array.isArray(entry?.evidenceRefs) ? entry.evidenceRefs : [];
    if (!refs.length) {
      rejected.push({ field, reason: 'NO_EVIDENCE' });
      return null;
    }
    if (allowed) {
      for (const ref of refs) {
        if (!allowed.has(ref)) {
          rejected.push({ field, reason: 'UNKNOWN_EVIDENCE:' + ref });
          return null;
        }
      }
    }
    return entry;
  };

  for (const entry of Array.isArray(delta.concepts) ? delta.concepts : []) {
    const safe = guard(entry, 'concepts');
    if (!safe) continue;
    const id = upsertConcept(context, decorate(safe), segmentId);
    if (id) ids.concepts.push(id);
  }
  for (const entry of Array.isArray(delta.formulas) ? delta.formulas : []) {
    const safe = guard(entry, 'formulas');
    if (!safe) continue;
    const id = upsertFormula(context, decorate(safe), segmentId);
    if (id) ids.formulas.push(id);
  }
  for (const entry of Array.isArray(delta.examples) ? delta.examples : []) {
    const safe = guard(entry, 'examples');
    if (!safe) continue;
    const id = upsertExample(context, decorate(safe), segmentId);
    if (id) ids.examples.push(id);
  }

  resolveParentConceptIds(context);

  if (section && section.sectionId) {
    if (section.action === 'start') {
      context.currentSectionId = section.sectionId;
      context.currentSectionTitle = section.title || context.currentSectionTitle;
      context.currentSectionPath = sectionPath.slice();
    } else if (!context.currentSectionId) {
      // continue without a known section becomes the first known section.
      context.currentSectionId = section.sectionId;
      if (sectionPath.length) context.currentSectionPath = sectionPath.slice();
    }
  }

  context.recentSegments = [...context.recentSegments.filter((s) => s !== segmentId), segmentId]
    .slice(-DEFAULT_LIMITS.recentSegments);

  return { applied: true, rejected, ids };
}
/** Render at most six concepts/formulas/examples per section; report excess counts without deleting stored data. */
const MAX_TREE_ITEMS_PER_SECTION = 6;

function newTreeNode(title, depth, path) {
  return {
    title,
    depth,
    path,
    children: [],
    concepts: [],
    formulas: [],
    examples: [],
  };
}

/**
 * @role Build the heading tree and attach concepts/formulas/examples to their section.
 * @input context with sectionPath-bearing items; sections from note/markdown-assembler (h3/h4).
 * @invariant Match the exact section path first, then the last title. With no sections, nodes are
 * created from sectionPath; unmatched items go to "Unassigned" rather than a guessed parent.
 */
function buildTitleTree(context, sections) {
  const source = Array.isArray(sections) ? sections.filter((item) => item && item.title) : [];
  const roots = [];
  const stack = [];
  const byPath = new Map();
  for (const section of source) {
    const title = String(section.title).trim();
    if (!title) continue;
    const depth = Number.isInteger(section.depth) ? section.depth : 3;
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    const parent = stack.length ? stack[stack.length - 1] : null;
    const node = newTreeNode(title, depth, [...(parent ? parent.path : []), title]);
    if (parent) parent.children.push(node);
    else roots.push(node);
    stack.push(node);
    byPath.set(node.path.map(keyOf).join('/'), node);
  }

  /** Only used when the note has no h3/h4 headings but the rebuilt index has section paths. */
  const ensurePath = (path) => {
    let parent = null;
    const prefix = [];
    for (const raw of path) {
      const title = String(raw || '').trim();
      if (!title) continue;
      prefix.push(title);
      const mapKey = prefix.map(keyOf).join('/');
      let node = byPath.get(mapKey);
      if (!node) {
        node = newTreeNode(title, parent ? parent.depth + 1 : 3, prefix.slice());
        if (parent) parent.children.push(node);
        else roots.push(node);
        byPath.set(mapKey, node);
      }
      parent = node;
    }
    return parent;
  };

  const unfiled = newTreeNode('（未归入现有章节）', 3, []);
  unfiled.synthetic = true;
  let hasUnfiled = false;

  const findNode = (item) => {
    const path = Array.isArray(item?.sectionPath)
      ? item.sectionPath.map((part) => String(part || '').trim()).filter(Boolean)
      : [];
    if (!path.length) return null;
    const exact = byPath.get(path.map(keyOf).join('/'));
    if (exact) return exact;
    if (!roots.length) return ensurePath(path);
    // Mixed H2 chapters and H3 subsections can produce a rebuilt path one level deeper than the heading tree; resolve by the final heading against the nearest node.
    const target = keyOf(path[path.length - 1]);
    let found = null;
    const walk = (list) => {
      for (const node of list) {
        if (keyOf(node.title) === target) found = node;
        walk(node.children);
      }
    };
    walk(roots);
    return found;
  };

  const attach = (items, field) => {
    for (const item of Array.isArray(items) ? items : []) {
      const node = findNode(item);
      if (node) node[field].push(item);
      else {
        hasUnfiled = true;
        unfiled[field].push(item);
      }
    }
  };
  attach(context?.concepts, 'concepts');
  attach(context?.formulas, 'formulas');
  attach(context?.examples, 'examples');

  if (hasUnfiled) roots.push(unfiled);
  return roots;
}

function treeItemLine(item, field) {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  if (field === 'concepts') {
    const name = clean(item?.name);
    if (!name) return '';
    const summary = clean(item?.definitionSummary).slice(0, 140);
    const conditions = clean(item?.conditions).slice(0, 90);
    return `概念：${name}${summary ? ` — ${summary}` : ''}${conditions ? `（条件：${conditions}）` : ''}`;
  }
  if (field === 'formulas') {
    const expression = clean(item?.expression);
    if (!expression) return '';
    const conditions = clean(item?.conditions).slice(0, 110);
    return `公式：${expression}${conditions ? `（条件：${conditions}）` : ''}`;
  }
  // Rebuilt example prompts may contain line breaks or an "Example:" prefix; flatten them before displaying a one-line heading.
  const question = clean(item?.questionSummary)
    .replace(/^(?:例题|例|练习题|习题)\s*[\d一二三四五六七八九十]*\s*[：:、.．]\s*/, '')
    .slice(0, 160);
  if (!question) return '';
  const step = clean(item?.currentStep).slice(-150);
  return `例题：${question}${step ? `（已写到：${step}）` : ''}`;
}

function resolveCurrentNode(roots, currentPath) {
  const path = Array.isArray(currentPath)
    ? currentPath.map((part) => String(part || '').trim()).filter(Boolean)
    : [];
  if (!path.length) return null;
  let exact = null;
  let lastMatch = null;
  const walk = (list) => {
    for (const node of list) {
      if (path.length === node.path.length && node.path.every((part, index) => keyOf(part) === keyOf(path[index]))) {
        exact = node;
      }
      if (keyOf(node.title) === keyOf(path[path.length - 1])) lastMatch = node;
      walk(node.children);
    }
  };
  walk(roots);
  // Identical headings can appear under different parents; match the full path first and fall back to the last same-named node only when needed.
  return exact || lastMatch;
}

function renderTreeNode(node, currentNode, lines, indent = 0) {
  const pad = '  '.repeat(Math.max(0, indent));
  lines.push(`${pad}- ${node.title}${node === currentNode ? '（当前章节）' : ''}`);
  const fields = ['concepts', 'formulas', 'examples'];
  const entries = [];
  for (const field of fields) {
    for (const item of Array.isArray(node[field]) ? node[field] : []) entries.push({ field, item });
  }
  const itemPad = `${pad}  `;
  for (let index = 0; index < entries.length; index += 1) {
    if (index >= MAX_TREE_ITEMS_PER_SECTION) {
      lines.push(`${itemPad}· 另有 ${entries.length - MAX_TREE_ITEMS_PER_SECTION} 条未列出`);
      break;
    }
    const line = treeItemLine(entries[index].item, entries[index].field);
    if (line) lines.push(`${itemPad}· ${line}`);
  }
  for (const child of node.children) renderTreeNode(child, currentNode, lines, indent + 1);
}

function rootOf(list, target) {
  if (!target) return null;
  for (const root of list) {
    let found = false;
    const walk = (node) => {
      if (node === target) found = true;
      for (const child of node.children) walk(child);
    };
    walk(root);
    if (found) return root;
  }
  return null;
}

/** When the budget can fit only the current section, output its root-to-current heading path without item details. */
function renderCurrentPath(root, current) {
  const trail = [];
  const walk = (node, path) => {
    const next = [...path, node];
    if (node === current) { trail.push(...next); return true; }
    for (const child of node.children) {
      if (walk(child, next)) return true;
    }
    return false;
  };
  walk(root, []);
  return trail
    .map((node, index) => `${'  '.repeat(index)}- ${node.title}${node === current ? '（当前章节）' : ''}`)
    .join('\n');
}

/**
 * @role Render the title tree within an approximate character budget.
 * @order Keep the current section's root even when it is older than the newest roots;
 *   other roots are dropped from oldest until the omission marker + body fits.
 * @failure Never invent headings/items; when even the current root does not fit,
 *   emit only its root-to-current path and say the tree was truncated.
 */
function formatTitleTree(roots, options = {}) {
  const list = Array.isArray(roots) ? roots.filter((node) => node && node.title) : [];
  if (!list.length) return '';
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars
    : DEFAULT_LIMITS.maxChars;
  const current = resolveCurrentNode(list, options.currentPath);
  const blocks = list.map((node) => {
    const lines = [];
    renderTreeNode(node, current, lines, 0);
    return lines.join('\n');
  });
  const currentRoot = current ? rootOf(list, current) : null;

  if (currentRoot) {
    const keep = new Set([list.indexOf(currentRoot)]);
    const renderKept = () => {
      const indexes = [...keep].sort((a, b) => a - b);
      const dropped = list.length - indexes.length;
      const body = indexes.map((index) => blocks[index]).join('\n');
      return dropped ? `（已省略 ${dropped} 个顶层章节）\n${body}` : body;
    };
    // Reserve the current section first; add other sections from newest to oldest only while they fit.
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (keep.has(index)) continue;
      keep.add(index);
      if (renderKept().length > maxChars) keep.delete(index);
    }
    let text = renderKept();
    if (text.length > maxChars) {
      text = `（标题树超出预算，仅保留当前章节路径）\n${renderCurrentPath(currentRoot, current)}`;
      if (text.length > maxChars) text = text.slice(0, maxChars) + '\n…（标题树已截断）';
    }
    return text;
  }

  const kept = blocks.slice();
  const render = () => {
    const dropped = blocks.length - kept.length;
    const body = kept.join('\n');
    return dropped ? `（已省略 ${dropped} 个顶层章节）\n${body}` : body;
  };
  // When there is no current section, retain legacy behavior: drop the oldest entries until the omission marker and remaining content fit.
  while (kept.length > 1 && render().length > maxChars) kept.shift();
  let text = render();
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n…（标题树已截断）`;
  }
  return text;
}

/**
 * @role Build the token-bounded prompt context.
 * @budget Default (titleTree=false): concepts/formulas/examples plus up to 12 section titles.
 * titleTree=true: the title tree replaces the section list; maxChars is not applied, and treeBudget/recentBudget constrain the tree and recent body independently.
 * Length is constrained independently by treeBudget (title tree) and recentBudget (recent body).
 * @invariant Recent body text belongs to the caller; section titles prevent duplicate headings.
 * @option titleTree defaults to false to preserve the output shape expected by existing callers and evaluations.
 */
function buildContextView(context, options = {}) {
  const maxChars = Number.isInteger(options.maxChars) ? options.maxChars : DEFAULT_LIMITS.maxChars;
  const lines = [];
  const sections = Array.isArray(options.sections) ? options.sections.filter((s) => s && s.title) : [];

  if (context.currentSectionTitle || context.currentSectionId) {
    lines.push(`当前章节：${context.currentSectionTitle || context.currentSectionId}`);
  }

  if (options.titleTree) {
    const tree = buildTitleTree(context, sections);
    const treeText = formatTitleTree(tree, {
      maxChars: Number.isInteger(options.treeBudget) ? options.treeBudget : DEFAULT_LIMITS.maxChars,
      currentPath: context.currentSectionPath,
    });
    if (treeText) {
      lines.push(`笔记标题树（按已写顺序；概念/公式/例题归入对应章节）：\n${treeText}`);
    }
  } else {
    if (sections.length) {
      // List titles only: the model needs to know which topics already have sections, not receive a summary of their content.
      lines.push('笔记里已有的章节（按顺序）：');
      for (const section of sections.slice(-DEFAULT_LIMITS.sectionListMax)) {
        const depth = Number.isInteger(section.depth) ? section.depth : 3;
        lines.push(`${'  '.repeat(Math.max(0, depth - 3))}- ${section.title}`);
      }
    }

    const concepts = context.concepts.slice(-DEFAULT_LIMITS.concepts);
    if (concepts.length) {
      lines.push('已讲概念（含已有解释摘要）：');
      for (const c of concepts) {
        const summary = String(c.definitionSummary || '').trim().slice(0, 160);
        const conditions = String(c.conditions || '').trim().slice(0, 100);
        lines.push(`- ${c.name}${summary ? `：${summary}` : ''}${conditions ? `（条件：${conditions}）` : ''}`);
      }
    }

    const formulas = context.formulas.slice(-DEFAULT_LIMITS.formulas);
    if (formulas.length) {
      lines.push('已讲公式（含适用条件与已记录符号）：');
      for (const f of formulas) {
        const conditions = String(f.conditions || '').trim().slice(0, 120);
        const symbols = String(f.symbols || '').trim().slice(0, 120);
        lines.push(`- ${f.expression}${conditions ? `（适用条件：${conditions}）` : ''}${symbols ? `（符号：${symbols}）` : ''}`);
      }
    }

    // Rebuilding Markdown cannot reliably determine whether a worked example was fully explained in class.
    // Do not interpret status=open as incomplete or omit historical steps marked completed.
    // Include the prompt and all written steps as deduplication context; the model still decides whether this segment adds a new step.
    const examples = context.examples.slice(-DEFAULT_LIMITS.examples);
    if (examples.length) {
      lines.push('已记录例题（题干与已有步骤；不代表解题状态）：');
      for (const e of examples) {
        const question = String(e.questionSummary || '').trim().slice(0, 180);
        const step = String(e.currentStep || '').trim().slice(-320);
        lines.push(`- ${question}${step ? `｜已有步骤：${step}` : ''}`);
      }
    }
  }

  let text = lines.join('\n');

  // Recent body excerpt shows what was written most recently so the model can avoid repeating completed explanations.
  // A structured concept/formula index is not enough: the model may see an example is present without knowing its solution steps were already written.
  // The model otherwise may not see that the previous segment already explained the complete Gauss-surface flux calculation.
  const recent = String(options.recentBody || '').trim();
  if (recent) {
    const budget = Number.isInteger(options.recentBudget) ? options.recentBudget : DEFAULT_LIMITS.recentBodyChars;
    const clipped = recent.length > budget ? `…（前文已截断）\n${recent.slice(-budget)}` : recent;
    const meta = options.recentMeta && Number.isInteger(options.recentMeta.paragraphCount)
      ? `；最近 ${options.recentMeta.paragraphCount}/${options.recentMeta.totalParagraphs} 段`
        + `${options.recentMeta.truncated ? '，受字符预算截断' : ''}`
      : '';
    const header = `## 已写入的最近正文（不要重写这些内容${meta}）`;
    text = text ? `${text}\n\n${header}\n${clipped}` : `${header}\n${clipped}`;
  }

  // In titleTree mode, the tree and recent body have independent budgets; do not truncate from the start and discard the current section first.
  // Never truncate the current section/title tree first; it is the context most needed to continue an explanation.
  if (!options.titleTree && text.length > maxChars) {
    // When over budget, remove the oldest concepts/formulas first; preserve the current section and unfinished examples.
    text = text.slice(text.length - maxChars);
    text = `（前文已省略）\n${text}`;
  }
  return text;
}

/**
 * @role Rebuild CourseContext deterministically from committed Markdown.
 * @extract Headings, bold terms, valid definitions, standalone formulas and examples.
 * @invariant Preserve source terms; never invent definitions or call a model.
 * @safety Mask timestamps/structural labels and inline math/code before term matching.
 */

/** Structural terms are headings or metadata in a course note, not examinable knowledge by themselves. */
const STRUCTURAL_TERMS = new Set([
  '结论', '小结', '总结', '定义', '定义式', '公式', '条件', '适用条件', '前提',
  '说明', '注意', '备注', '例', '例题', '题目', '解', '解答', '分析', '思路',
  '要点', '关键', '重点', '难点', '易错点', '背景', '物理背景', '原理', '推导',
  '步骤', '方法', '性质', '特点', '应用', '区别', '联系', '对比', '补充',
  // Structured labels emitted by the active course-flow renderer.
  '定义与核心', '成立条件', '推导与步骤', '公式与条件', '结果', '总结与重点',
  // Metadata describes the note itself rather than course knowledge.
  // Real notes previously produced invalid cards such as "What is the course topic?" from metadata labels.
  '课程主题', '课程信息', '课程基本信息', '适用场景', '适用范围', '基本信息',
  '核心知识点', '知识点', '考点', '复习笔记', '学习目标', '摘要', '概览',
]);

/** Metadata-heading patterns; a match is not treated as a concept. */
const META_NAME_RE = /(?:基本信息|课程主题|适用场景|学习目标|复习笔记|知识点清单|本章预期)/;

/** Timestamp patterns such as 11:11 or 1:02:03 are plugin entry headers, not concepts. */
const TIMESTAMP_RE = /^\d{1,3}(?::\d{1,2}){1,2}$/;

/** Remove inline formulas and code so markers such as ** and $ do not interfere with term and sentence parsing. */
function stripInlineMath(text) {
  return String(text || '')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\$[^$\n]*\$/g, ' ');
}

/** Remove Markdown emphasis markers so they do not remain in extracted term names. */
function stripEmphasis(text) {
  return String(text || '').replace(/\*{1,3}/g, '').trim();
}

/**
 * @role Accept bold text only when it can name a reusable concept.
 * @reject >24 characters, structural/meta labels, timestamps, sentence fragments and verb-led claims.
 * @evidence Heuristics were tuned against three real course notes; see regression fixtures.
 */
function isConceptName(name) {
  const raw = stripEmphasis(name);
  if (!raw || raw.length < 2 || raw.length > 24) return false;
  if (TIMESTAMP_RE.test(raw)) return false;
  if (STRUCTURAL_TERMS.has(raw)) return false;
  if (META_NAME_RE.test(raw)) return false;
  // Numbers and punctuation alone are not terms.
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(raw)) return false;
  // A clause beginning with a verb/adverb phrase is a sentence, not a named term.
  if (/^(?:要求|需要|应当|应该|可以|必须|一共有|只有|如果|当|由于|为了|注意|记住|老师)/.test(raw)) return false;
  // A fragment ending in a function word is likely incomplete.
  if (/[的了呢吗吧啊]$/.test(raw)) return false;
  // Reject fragments split by inline formulas when neither side forms a complete term.
  if (/[\u4e00-\u9fa5]\s+[\u4e00-\u9fa5]/.test(raw) && raw.length > 6) return false;

  /*
   * These four filters come from real course-note evaluation: one 7,257-character note produced 18 cards, six of which were unusable.
   * A real 7,257-character course note produced 18 cards, six of which were unusable.
   *
   * The shared rule is: prefer fewer cards over a card whose answer does not address the question.
   */

  // 1. Reject whole-sentence claims; bold text may emphasize a conclusion rather than name a term.
  // Bold formatting in course notes is also used for conclusions and is not sufficient evidence of a term.
  if (/就是|意味着|等于|称为|叫做|表明|说明|可见|换言之/.test(raw)) return false;
  // Reject relationship statements such as proportionality or one quantity depending on another; these are conclusions, not concepts.
  // These are emphasized conclusions, not named concepts suitable for flashcards.
  if (/只与|仅与|均与|都与|成正比|成反比|与.+有关|与.+无关/.test(raw)) return false;

  // 2. Reject section headings mistakenly extracted as terms.
  // Markdown heading numbers can remain in bold body text after note reconstruction.
  if (/^\s*[\d一二三四五六七八九十]+(?:\.\d+)*\s/.test(raw)) return false;
  if (/^(?:第\s*[\d一二三四五六七八九十]+\s*[章节讲部分])/.test(raw)) return false;

  // 3. Reject action phrases such as applying a theorem or performing an expansion.
  // A verb-centered phrase describes an operation, not a named concept.
  if (/(?:作|做|进行|利用|借助|代入|求解|计算|推导|展开|化简|整理)(?:泰勒|高斯|积分|微分|近似|展开|计算|求解)?$/.test(raw)) return false;

  // 4. Reject truncated fragments that end with a conjunction or preposition.
  // Ending with a function word indicates that the source sentence was cut off.
  if (/[的或与和及之并以在于对把将被所]+$/.test(raw) && raw.length <= 8) return false;

  return true;
}

/**
 * @role Extract the first valid definition for a concept.
 * @order Inline sentence first; list-item definition is the fallback.
 * @invariant Reject parallel-item bleed; keep each term's own definition.
 */
/**
 * @role Reject text that cannot safely answer a concept card.
 * @reject Continuations, prompts, classroom narration, transcription notes and fragments.
 * The explicit known-state marker is valid only when the sentence contains a conclusion or definition clause.
 * @invariant Prefer an empty definition to a misleading answer.
 */
function looksLikeDefinition(text) {
  const s = String(text || '').replace(/\s+/g, '').trim();
  if (s.length < 8) return false;
  // A fragment starting with punctuation is a continuation of a previous sentence.
  if (/^[；;，,。、）)】」』的]/.test(s)) return false;
  // A fragment starting with a conjunction is likely the second half of another sentence.
  if (/^(?:和|与|及|或|并且|而且|但是|而是)/.test(s)) return false;
  // Distinguish question prompts, sentence continuations, and action descriptions from definitions.
  if (/^(?:求|设|解|试|请|——|--|—|所以|因此|于是|则|把|将|令|代入|利用|根据|通过|借助)/.test(s)) return false;
  /*
   * 
   * - A problem prompt, such as a given value followed by a request to calculate a field.
   * - A definition clause that contains a result/definition verb such as "therefore", "equals", or "is".
   * A valid example is a Gauss-law definition containing a conclusion verb such as "therefore", "we obtain", or "is".
   * Earlier versions rejected both forms and dropped a core Gauss-law card.
   */
  if (/^已知/.test(s)) {
    const hasConclusion = /得到|可得|可知|就是|因此|则|等于|成立/.test(s);
    if (!hasConclusion) return false;
  }
  // Reject narration about the lecture process rather than a definition of the concept.
  if (/^(?:老师|画面|板书|视频|这里|接下来|下面|我们|大家)/.test(s)) return false;
  // Reject sentence tails that begin with a connective or end with a dangling function word.
  if (/^(?:画面上的|就是|也就是|这是)/.test(s)) return false;
  // Narration examples such as "the instructor says" or "before introducing these concepts" describe the lecture, not the knowledge.
  // Such sentences describe what happened in class rather than what the concept means.
  if (/^(?:并说明|并指出|并强调|接着说|然后说|顺便|此处|这里|上面|之前)/.test(s)) return false;
  /**
   * Reject narration about what the instructor is doing only when the narration
   * appears at the beginning of the sentence.
   *
   * Do not reject a valid definition merely because it ends with a reminder such as
   * "the instructor emphasizes this point". Real course notes often place a reminder
   * after a complete definition.
   */
  if (/^(?:说这是|会讲到|先提出|强调|提到)/.test(s)) return false;
  if (/^(?:并说明|并指出|并强调)/.test(s)) return false;
  /*
   * Lecture narration describes how the teacher explains something, not what the knowledge is.
   *
   * Real-note evaluation confirmed that such narration should not become a review answer.
   * Example of rejected lecture narration: a sentence describing the order in which the instructor introduces concepts.
   * The following conclusion may be valid knowledge, but it does not define the heading term.
   * Treating the sentence as a definition for another term would create an invalid review card.
   *
   * Reject narration beginning with phrases such as "before discussing" or "returning to", and sentences led by "the instructor first/then".
   */
  if (/^(?:在讲|讲到|回到|说到|前面提到|前面说过|上节课|这节|本节)/.test(s)) return false;
  if (/^老师(?:先|又|接着|再|还|继续|强调|指出|提醒|说)/.test(s)) return false;

  /*
   * The following examples come from real course notes and represent two invalid cards in an 18-card sample.
   */

  // Reject dangling clauses that begin after a sentence boundary.
  // A fragment beginning with a connective is the continuation of a previous sentence and is not meaningful as a standalone answer.
  if (/^[，,、；;）)]/.test(s)) return false;
  // A sentence ending in "what/how much" is a question, not a definition.
  if (/(?:什么|多少|怎样|如何|是否)[？?]?$/.test(s)) return false;

  // Transcription correction notes are for editors, not review material.
  // Transcription/editorial notes are for reviewers, not study material.
  if (/^[（(]\s*(?:字幕|听写|转写|原文|疑为|应为|备注)/.test(s)) return false;
  if (/字幕作|听写作|转写作/.test(s)) return false;

  return true;
}

function definitionFor(text, fromIndex) {
  const inline = definitionAfter(text, fromIndex);
  if (inline) return looksLikeDefinition(inline) ? inline : '';

  // Fallback: when a term appears at the start of a list item or paragraph, use the text after its colon/dash.
  const before = text.slice(0, fromIndex);
  const lineStart = before.lastIndexOf('\n') + 1;
  const lineHead = before.slice(lineStart);
  // Treat it as a list item only when the prefix contains nothing except a list marker and whitespace.
  if (!/^\s*(?:[-*+]|\d+[.、)])\s*$/.test(lineHead)) return '';

  // Inspect the rest of the current line and extract the text after its first colon or dash.
  const restOfLine = text.slice(fromIndex);
  const lineEnd = restOfLine.indexOf('\n');
  const line = lineEnd >= 0 ? restOfLine.slice(0, lineEnd) : restOfLine;
  const m = /^\s*(?:：|:)\s*(.+)$/.exec(line) || /^\s*[-–—]+\s*(.+)$/.exec(line);
  if (!m) return '';
  const body = m[1].trim().replace(/[。；;]\s*$/, '');
  if (!looksLikeDefinition(body)) return '';
  return body.slice(0, 200);
}
function definitionAfter(text, fromIndex) {
  const rest = text.slice(fromIndex);
  // Blank lines define paragraph boundaries.
  const paragraph = rest.split(/\n\s*\n/)[0] || '';
  const flattened = paragraph
    .replace(/\s+/g, ' ')
    .replace(/^\s*[：:，,。.\-–—]\s*/, '')
    .replace(/^和\s*/, '')
    .trim();
  // Split at sentence-ending punctuation after masking inline formulas, whose internal semicolons are not sentence boundaries.
  const withoutInline = flattened.replace(/\$[^$\n]*\$/g, '\u00a7');
  const sentences = withoutInline.split(/(?<=[。！？!?])/).map((s) => s.trim()).filter(Boolean);
  if (!sentences.length) return '';

  const inlineMath = flattened.match(/\$[^$\n]*\$/g) || [];
  let cursor = 0;
  const restore = (s) => s.replace(/\u00a7/g, () => inlineMath[cursor++] ?? '');

  /**
   * Recognize introductory sentences that only say a concept belongs to a larger
   * system without actually defining it.
   *
   * Keep the heuristic deliberately narrow. It skips phrases such as "one of the
   * important components" but must not suppress a concise, valid definition.
   */
  const isFiller = (s) => {
    const t = s.replace(/^[：:，,。\s]+/, '').trim();
    if (!/[\u4e00-\u9fa5]/.test(t)) return false;
    if (/组成部分|之一[。]?$|非常重要的|常见的.{0,4}之一/.test(t) && t.length <= 40) return true;
    return false;
  };

  let picked = '';
  let skippedFiller = false;
  for (const sentence of sentences) {
    const restored = restore(sentence);
    if (isFiller(restored)) { skippedFiller = true; continue; }
    picked = restored;
    break;
  }
  // If every candidate is an introductory phrase, fall back to the first sentence and let looksLikeDefinition() decide.
  if (!picked) {
    cursor = 0;
    picked = restore(sentences[0]);
  } else if (skippedFiller) {
    // After skipping introductory phrasing, remove tails such as "what it means is:" that only introduce a subordinate clause.
    picked = picked.replace(/^它?(?:说明|描述|表示|指出)的?(?:事情|内容)?是\s*[：:]\s*/, '');
  }

  picked = picked.trim();
  // A sentence beginning with a coordinating conjunction is likely the second half of another sentence, not a definition.
  if (/^(?:和|与|及|或|、)/.test(picked)) return '';
  // A sentence beginning with another bold term explains that term, not the current one.
  if (/^\*\*/.test(picked)) return '';
  // A fragment that is too short is not a usable definition.
  if (picked.replace(/\s+/g, '').length < 8) return '';
  return picked
    .replace(/^[：:，,\s]+/, '')
    /*
     * Remove trailing teaching reminders such as "the instructor emphasizes this point"; they are not part of the definition.
     *
     * Keeping the reminder out makes the answer cleaner to review.
     * Split only at a leading em dash or the explicit instructor-reminder phrase; preserve explanatory dashes inside the definition.
     */
    .replace(/\s*(?:——|—)\s*老师(?:强调|指出|提醒|说)[\s\S]*$/, '')
    .replace(/[，,]\s*老师(?:强调|指出|提醒|说)[\s\S]*$/, '')
    .replace(/[。；;，,]\s*$/, '')
    .trim();
}
/**
 * @role Normalize a section title for grouping only.
 * @invariant Keep the original title and numbering for display/source navigation.
 */
function sectionDedupeKey(title) {
  let out = String(title || '').trim();
  if (!out) return '';
  out = out.replace(/^\s*(?:第\s*[\d一二三四五六七八九十]+\s*(?:讲|节|章|部分)\s*[：:、.]?\s*)/, '');
  out = out.replace(/^\s*[\d一二三四五六七八九十]+(?:\.\d+)*\s*[.、)]?\s+/, '');
  out = out.replace(/[：:].*$/, '');   // A subtitle does not determine section ownership.
  return out.replace(/\s{2,}/g, ' ').trim();
}

function sectionPathAt(text, position) {
  const stack = [];
  const before = String(text || '').slice(0, Math.max(0, position));
  for (const line of before.split('\n')) {
    const match = /^\s{0,3}(#{2,4})\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const title = match[2].replace(/\s+#+\s*$/, '').trim();
    const depth = match[1].length;
    if (depth === 2) {
      // H2 headings start new top-level sections and reset the heading stack.
      // Container headings such as "Lesson Notes" and "Course Info" are not section nodes.
      //
      // A previous implementation ignored H2 headings outside the managed lesson-notes section.
      // Notes that use H2 directly for chapters previously produced an empty section path, leaving concepts, formulas, and examples unassigned.
      // Identically named terms across chapters could then be merged incorrectly.
      stack.length = 0;
      if (title !== '随堂笔记') {
        while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
        if (title && !/课程基本信息|课程信息/.test(title)) stack.push({ depth, title });
      }
      continue;
    }
    while (stack.length && stack[stack.length - 1].depth >= depth) stack.pop();
    if (title && title !== '随堂笔记' && !/课程基本信息|课程信息/.test(title)) stack.push({ depth, title });
  }
  return stack.map((item) => item.title);
}

function sourceMsAt(text, position) {
  const before = String(text || '').slice(0, Math.max(0, position));
  const marker = /^\s{0,3}[-*+]\s+\*\*(\d{1,3}:\d{2}(?::\d{2})?)\*\*(.*)$/gm;
  let match;
  let result = null;
  while ((match = marker.exec(before)) !== null) {
    // Prefer an exact URL timestamp; the visible marker is a fallback.
    const queryTime = /[?&]t=(\d+)/.exec(match[2]);
    if (queryTime) {
      const seconds = Number(queryTime[1]);
      if (Number.isFinite(seconds)) result = seconds * 1000;
      continue;
    }
    const parts = match[1].split(':').map(Number);
    const seconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
    if (Number.isFinite(seconds)) result = seconds * 1000;
  }
  return result;
}

/**
 * @role Extract local raster embeds from Obsidian wiki and Markdown syntax.
 * @allow Relative PNG/JPEG/WebP paths only; reject absolute and parent-traversal paths.
 */
function imagePathsIn(text) {
  const paths = [];
  const accept = (raw) => {
    const candidate = String(raw || '').split('|')[0].trim().replace(/\\/g, '/');
    if (!candidate || candidate.startsWith('/') || candidate.split('/').some((part) => part === '..')
      || !/\.(?:png|jpe?g|webp)$/i.test(candidate)) return;
    if (!paths.includes(candidate)) paths.push(candidate);
  };
  const source = String(text || '');
  // Obsidian wikilinks cannot span lines; otherwise subsequent body text could be consumed as part of the embed.
  for (const match of source.matchAll(/!\[\[([^\]\n]+)\]\]/g)) accept(match[1]);
  // Markdown image URLs may contain spaces or parentheses; parse only through the first closing parenthesis.
  for (const match of source.matchAll(/!\[[^\]\n]*\]\(([^)\n]+)\)/g)) accept(match[1]);
  return paths;
}

/**
 * @role Attach nearby visual embeds to a concept definition.
 * @scope Inspect at most two following paragraphs; stop at the next heading.
 * @invariant Never associate an image from a later section.
 */
function imageParagraphsAfter(text, position, { maxParagraphs = 2 } = {}) {
  const source = String(text || '');
  const right = source.indexOf('\n\n', position);
  if (right < 0) return '';
  let cursor = right + 2;
  const chunks = [];
  for (let i = 0; i < maxParagraphs && cursor < source.length; i += 1) {
    const next = source.indexOf('\n\n', cursor);
    const chunk = source.slice(cursor, next < 0 ? source.length : next);
    if (/^\s{0,3}#{1,6}\s/.test(chunk)) break;
    chunks.push(chunk);
    if (next < 0) break;
    cursor = next + 2;
  }
  return chunks.join('\n\n');
}

function paragraphAround(text, position) {
  const source = String(text || '');
  const left = source.lastIndexOf('\n\n', Math.max(0, position - 1));
  const right = source.indexOf('\n\n', position);
  return source.slice(left < 0 ? 0 : left + 2, right < 0 ? source.length : right);
}

/**
 * Restore formula metadata only from explicit labels in the immediately adjacent
 * Markdown paragraphs. Never infer symbols, conditions or a derivation from the
 * formula's shape: a guessed answer is worse than a missing card.
 */
function formulaMetadataAround(text, start, end) {
  const source = String(text || '');
  const leftBreak = source.lastIndexOf('\n\n', Math.max(0, start - 1));
  const blockStart = leftBreak < 0 ? 0 : leftBreak + 2;
  const rightBreak = source.indexOf('\n\n', end);
  const blockEnd = rightBreak < 0 ? source.length : rightBreak;

  const previousEnd = Math.max(0, blockStart - 2);
  const previousBreak = source.lastIndexOf('\n\n', Math.max(0, previousEnd - 1));
  const previous = blockStart > 0
    ? source.slice(previousBreak < 0 ? 0 : previousBreak + 2, previousEnd)
    : '';
  const nextStart = blockEnd < source.length ? blockEnd + 2 : source.length;
  const nextBreak = source.indexOf('\n\n', nextStart);
  const next = nextStart < source.length
    ? source.slice(nextStart, nextBreak < 0 ? source.length : nextBreak)
    : '';
  const candidates = [previous, source.slice(blockStart, blockEnd), next];

  const patterns = {
    symbols: /^\s*(?:[-*+]\s*)?(?:\*\*)?(?:符号说明|符号含义|各符号含义|变量说明|物理量含义)(?:\*\*)?\s*[：:]\s*(.+?)\s*$/u,
    conditions: /^\s*(?:[-*+]\s*)?(?:\*\*)?(?:适用条件|成立条件|使用条件)(?:\*\*)?\s*[：:]\s*(.+?)\s*$/u,
    derivation: /^\s*(?:[-*+]\s*)?(?:\*\*)?(?:推导过程|推导步骤|证明过程|证明步骤)(?:\*\*)?\s*[：:]\s*(.+?)\s*$/u,
  };
  const result = { symbols: '', conditions: '', derivation: '' };
  for (const paragraph of candidates) {
    for (const line of paragraph.split('\n')) {
      for (const [field, pattern] of Object.entries(patterns)) {
        if (result[field]) continue;
        const match = pattern.exec(line);
        if (match?.[1]) {
          const value = match[1].trim().replace(/[。；;]\s*$/, '');
          result[field] = value.slice(0, field === 'derivation' ? 800 : 240);
        }
      }
    }
  }
  return result;
}

function cleanExampleText(text) {
  return String(text || '').split('\n')
    .filter((line) => !/^\s*[-*+]\s+\*\*\d{1,3}:\d{2}(?::\d{2})?\*\*/.test(line))
    .filter((line) => !/^\s*<!--/.test(line) && !/!\[\[/.test(line))
    .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+[.、)）]\s*)/, '').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Parse the structured note shape produced by ai/course-flow.js:
 * ### knowledge point, > [!abstract] conclusion, bold field labels,
 * > [!example] worked example and > [!warning] pitfalls.
 * Legacy free-form notes remain handled by the original extractors below.
 */
function extractCourseFlowStructured(text, courseId = '') {
  let cursor = 0;
  const lines = text.split('\n').map((line) => {
    const item = { line, start: cursor };
    cursor += line.length + 1;
    return item;
  });
  const sections = [];
  let current = null;
  for (const item of lines) {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(item.line);
    if (heading) {
      const level = heading[1].length;
      if (current && level <= 3) { sections.push(current); current = null; }
      if (level === 3) current = { title: heading[2].trim(), start: item.start, lines: [] };
      continue;
    }
    if (current) current.lines.push(item);
  }
  if (current) sections.push(current);

  const concepts = [];
  const examples = [];
  const ranges = [];
  for (const section of sections) {
    const callouts = [];
    for (let index = 0; index < section.lines.length; index += 1) {
      const item = section.lines[index];
      const marker = /^>\s*\[!(abstract|example|warning|info)\][+-]?\s*(.*)$/i.exec(item.line.trim());
      if (!marker) continue;
      const content = [];
      let next = index + 1;
      while (next < section.lines.length && /^\s*>/.test(section.lines[next].line)) {
        content.push(section.lines[next].line.replace(/^\s*>\s?/, ''));
        next += 1;
      }
      callouts.push({ type: marker[1].toLowerCase(), title: marker[2].trim(), start: item.start, lines: content });
      index = next - 1;
    }
    const labels = new Map([
      ['定义与核心', 'definition'], ['成立条件', 'conditions'], ['推导与步骤', 'steps'],
      ['公式与条件', null], ['对比', null], ['易错点', 'pitfalls'],
    ]);
    const fields = { definition: [], conditions: [], steps: [], pitfalls: [] };
    let activeField = null;
    for (const item of section.lines) {
      const trimmed = item.line.trim();
      const label = /^\*\*([^*]+)\*\*\s*$/.exec(trimmed);
      if (label) {
        activeField = labels.has(label[1]) ? labels.get(label[1]) : null;
        continue;
      }
      if (!activeField) continue;
      if (/^>\s*\[!/.test(trimmed) || /^回看[：:]/.test(trimmed)) { activeField = null; continue; }
      if (!trimmed) continue;
      fields[activeField].push(trimmed);
    }
    const listItems = (values) => values.map((line) => line.replace(/^(?:[-*+]|\d+[.、)）])\s*/, '').trim()).filter(Boolean);
    const abstract = callouts.find((item) => item.type === 'abstract');
    const warning = callouts.find((item) => item.type === 'warning');
    const oneLine = abstract ? abstract.lines.map((line) => line.trim()).filter(Boolean).join(' ').trim() : '';
    const definitionBody = fields.definition.join('\n').trim();
    const conditions = listItems(fields.conditions);
    const steps = listItems(fields.steps);
    const pitfalls = listItems([...fields.pitfalls, ...(warning ? warning.lines.map((line) => line.replace(/^>\s?/, '').trim()) : [])]);
    const exampleCallouts = callouts.filter((item) => item.type === 'example');
    const isStructured = Boolean(abstract || exampleCallouts.length || fields.definition.length || fields.steps.length);
    if (!isStructured) continue;
    const sectionEnd = section.lines.length ? section.lines[section.lines.length - 1].start + section.lines[section.lines.length - 1].line.length : section.start;
    ranges.push({ start: section.start, end: sectionEnd });
    const sectionPath = sectionPathAt(text, section.start);
    const sectionId = rebuiltSectionId(sectionPath);
    const sectionTitle = sectionPath[sectionPath.length - 1] || section.title;
    const firstSeenMs = sourceMsAt(text, section.start);
    const definitionSummary = [oneLine, definitionBody].filter(Boolean).join('\n\n').trim();
    if (definitionSummary && concepts.length < DEFAULT_LIMITS.concepts) {
      concepts.push({
        conceptId: rebuiltEntityId('concept', courseId, sectionPath, section.title),
        name: section.title,
        definitionSummary,
        conditions: conditions.join('；'),
        derivation: steps.join('；'),
        pitfalls: pitfalls.join('；'),
        sectionPath, sectionId, sectionTitle, parentConceptId: '',
        evidenceRefs: [], imagePaths: imagePathsIn(definitionBody), firstSeen: 'rebuilt', lastSeen: 'rebuilt', firstSeenMs, lastSeenMs: firstSeenMs,
      });
    }
    for (const callout of exampleCallouts) {
      if (examples.length >= DEFAULT_LIMITS.examples) break;
      const questionLines = [];
      const solutionLines = [];
      const resultLines = [];
      let mode = 'question';
      for (const raw of callout.lines) {
        const line = raw.trim();
        if (!line) continue;
        const labeled = /^(?:\*\*)?(题目|问题|题干|解答|解答过程|求解过程|解题过程|解|结果)(?:\*\*)?\s*[：:]\s*(.*)$/.exec(line);
        if (labeled) {
          const label = labeled[1];
          if (label === '解' || label.includes('解')) mode = 'solution';
          else if (label === '结果') mode = 'result';
          else mode = 'question';
          if (labeled[2].trim()) {
            (mode === 'question' ? questionLines : mode === 'solution' ? solutionLines : resultLines).push(labeled[2].trim());
          }
          continue;
        }
        (mode === 'question' ? questionLines : mode === 'solution' ? solutionLines : resultLines).push(line);
      }
      if (!solutionLines.length && questionLines.length > 1) {
        // Unlabelled callout: first paragraph is problem material, remaining lines are the recorded solution.
        solutionLines.push(...questionLines.splice(0).slice(1));
      }
      const question = questionLines.join(' ').replace(/\s+/g, ' ').replace(/^(?:题目|问题|已知)\s*[：:]\s*/, '').trim();
      const result = resultLines.join(' ').replace(/\s+/g, ' ').trim();
      const steps = listItems(solutionLines);
      if (result) steps.push(`结果：${result}`);
      if (!question || question.length < 6 || !steps.length) continue;
      const name = callout.title || question.slice(0, 60);
      const atMs = sourceMsAt(text, callout.start);
      examples.push({
        exampleId: rebuiltEntityId('example', courseId, sectionPath, question),
        name, questionSummary: question, currentStep: steps.join('\n'), status: result ? 'completed' : 'open',
        sectionPath, sectionId, sectionTitle, parentConceptId: '', evidenceRefs: [],
        imagePaths: imagePathsIn(callout.lines.join('\n')), firstSeen: 'rebuilt', lastSeen: 'rebuilt', firstSeenMs: atMs, lastSeenMs: atMs,
      });
    }
  }
  return { concepts, examples, ranges };
}

/** Recover only example headings that contain distinct question material and recorded solution steps. */
function rebuildExamples(text, context, courseId = '') {
  // Real course notes contain worked examples in two forms; support both or examples may disappear from the card set.
  // A. Standalone heading, e.g. ### Example 1; the section path comes from the heading tree.
  // B. Inline body prompt, e.g. "Example: given ..., solve ..."; capture until the next heading or example prompt.
  // The previous implementation recognized only form A, while the model often produces form B.
  const headings = /^\s{0,3}(#{3,5})\s+(.+?)\s*$/gm;
  const found = [];
  let match;
  while ((match = headings.exec(text)) !== null) {
    const title = match[2].trim().replace(/\s+#+\s*$/, '');
    if (!/^(?:例题|例|练习题|习题)\s*[\d一二三四五六七八九十百]*(?:[：:、.．-].*)?$/u.test(title)) continue;
    found.push({ depth: match[1].length, title, start: match.index, bodyStart: headings.lastIndex, inline: false });
  }

  // Inline form: a line beginning with Example/Exercise followed by a separator. Do not match prose such as "for example".
  // Otherwise ordinary explanations would be misclassified as problem prompts.
  const inlinePattern = /^[ \t]{0,3}(?:例题|练习题|习题)\s*[\d一二三四五六七八九十百]*\s*[：:、.．]\s*(.+)$/gmu;
  while ((match = inlinePattern.exec(text)) !== null) {
    // Do not count a range already registered from the heading-based form.
    if (found.some((item) => match.index >= item.start && match.index < item.bodyStart)) continue;
    found.push({
      depth: 6, // Inline examples have no heading level and are terminated only by the next heading.
      title: match[1].trim(),
      start: match.index,
      bodyStart: inlinePattern.lastIndex,
      inline: true,
      firstLine: match[1].trim(),
    });
  }
  found.sort((a, b) => a.start - b.start);

  for (const item of found) {
    if (context.examples.length >= DEFAULT_LIMITS.examples) break;
    let end = text.length;
    // Both forms end at the next heading or the next inline example prompt.
    const boundary = /^\s{0,3}(#{1,5})\s+/gm;
    boundary.lastIndex = item.bodyStart;
    let headingMatch;
    while ((headingMatch = boundary.exec(text)) !== null) {
      if (item.inline || headingMatch[1].length <= item.depth) {
        end = headingMatch.index;
        break;
      }
    }
    if (item.inline) {
      inlinePattern.lastIndex = item.bodyStart;
      const nextExample = inlinePattern.exec(text);
      if (nextExample && nextExample.index < end) end = nextExample.index;
      inlinePattern.lastIndex = 0;
    }
    const body = text.slice(item.bodyStart, end);
    const cleaned = cleanExampleText(item.inline ? `${item.firstLine}\n\n${body}` : body);
    const paragraphs = cleaned.split(/\n\s*\n/).map((value) => value.trim()).filter(Boolean);
    if (!paragraphs.length) continue;
    let questionSummary = paragraphs[0].replace(/^(?:题目|问题|已知)\s*[：:]\s*/, '').trim();
    let steps = paragraphs.slice(1).join('\n\n').trim();
    if (!steps) {
      const labeled = /(?:解题步骤|求解过程|解答步骤|解题思路|分析与求解|解答|解)\s*[：:]\s*([\s\S]+)/.exec(questionSummary);
      if (labeled && labeled[1].trim().length >= 8) {
        steps = labeled[1].trim();
        questionSummary = questionSummary.slice(0, labeled.index).trim();
      }
    }
    if (!questionSummary || questionSummary.length < 6) continue;
    const headingName = item.title.replace(/^(?:例题|例|练习题|习题)\s*/, '').replace(/^[：:、.．-]+/, '').trim();
    const name = headingName && !/^\d+$/.test(headingName) ? headingName : questionSummary.slice(0, 60);
    const sectionPath = sectionPathAt(text, item.start);
    const sectionId = rebuiltSectionId(sectionPath);
    const atMs = sourceMsAt(text, item.start);
    context.examples.push({
      exampleId: rebuiltEntityId('example', courseId, sectionPath, questionSummary),
      name,
      questionSummary,
      currentStep: steps,
      status: 'open',
      sectionPath,
      sectionId,
      sectionTitle: sectionPath[sectionPath.length - 1] || '',
      parentConceptId: '',
      evidenceRefs: [],
      imagePaths: imagePathsIn(body),
      firstSeen: 'rebuilt',
      lastSeen: 'rebuilt',
      firstSeenMs: atMs,
      lastSeenMs: atMs,
    });
  }
}

function rebuildFromMarkdown(markdown, options = {}) {
  const context = emptyContext();
  const courseId = String(options?.courseId || '').trim();
  const text = String(markdown || '').replace(/\r\n/g, '\n');
  const structured = extractCourseFlowStructured(text, courseId);
  const lines = text.split('\n');
  const heading = /^\s{0,3}(#{2,4})\s+(.+)$/;
  let lineStart = 0;
  for (const line of lines) {
    const currentLineStart = lineStart;
    lineStart += line.length + 1;
    const match = heading.exec(line);
    if (!match) continue;
    const title = match[2].trim();
    if (!title || title === '随堂笔记' || /课程基本信息|课程信息/.test(title)) continue;
    context.currentSectionTitle = title;
    context.currentSectionPath = sectionPathAt(text, currentLineStart + line.length);
    context.currentSectionId = rebuiltSectionId(context.currentSectionPath) || null;
  }

  // Standalone display-math block: $$ ... $$. Preserve its contents without algebraic simplification.
  const formulas = new Map();
  const blockMath = /\$\$\s*\n?([\s\S]*?)\n?\s*\$\$/g;
  let mathMatch;
  while ((mathMatch = blockMath.exec(text)) !== null) {
    const expression = mathMatch[1].replace(/\s+/g, ' ').trim();
    if (!expression) continue;
    // The same expression may be taught in different chapters; keep one record
    // per section, matching applyDelta/toStudyUnits dedupe semantics.
    const sectionPath = sectionPathAt(text, mathMatch.index);
    const key = expression + '\u0000' + sectionPath.map(keyOf).join('/');
    if (!formulas.has(key)) {
      formulas.set(key, {
        expression,
        position: mathMatch.index,
        end: blockMath.lastIndex,
        sectionPath,
      });
    }
  }

  // Find terms in the copy with formulas and inline code masked; formula markers can split the term name.
  // Replace masked spans with equal-length spaces so source offsets remain aligned.
  // Replace masked spans with equal-length spaces so term offsets remain aligned, including terms containing dollar signs.
  const masked = text
    .replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length))
    .replace(/\$\$[\s\S]*?\$\$/g, (m) => ' '.repeat(m.length))
    .replace(/\$[^$\n]*\$/g, (m) => ' '.repeat(m.length));

  // Collapse repeated whitespace left behind by equal-length masking.
  const bold = /\*\*([^*\n]{2,24})\*\*/g;
  let match;
  const seen = new Set();
  // A term may appear multiple times; only the first occurrence may provide a usable definition.
  // A parallel clause may not contain the definition; a later list item may provide the formal definition for the same term.
  // Collect all occurrences first, then choose the first one with a definition or applicable condition.
  //
  // Include sectionPath in the grouping key; the same term taught in different chapters is two distinct knowledge units.
  // These are separate knowledge units; merging them would lose the later chapter's content and section attribution.
  // This matches the formula key (expression + sectionPath) and applyDelta key (name + sectionPath).
  // Merge repeated definitions only within the same section.
  const occurrences = new Map();
  while ((match = bold.exec(masked)) !== null) {
    if (structured.ranges.some((range) => match.index >= range.start && match.index < range.end)) continue;
    const name = stripEmphasis(match[1]).replace(/\s{2,}/g, ' ').trim();
    if (!isConceptName(name)) continue;
    const nameKey = keyOf(name.replace(/\$[^$]*\$/g, ''));
    if (!nameKey) continue;
    const from = match.index + match[0].length;
    // Use the normalized deduplication key rather than the raw heading.
    // Punctuation variants of the same heading can normalize to the same display title.
    // Group by normalized title and section path so these variants do not create duplicate cards under separate sections.
    // Keep the original heading for display (see sectionPathAt()).
    const sectionKey = sectionPathAt(text, from).map(sectionDedupeKey).map(keyOf).join('/');
    const key = `${nameKey}\u0000${sectionKey}`;
    if (!occurrences.has(key)) occurrences.set(key, { name, key, positions: [] });
    occurrences.get(key).positions.push(from);
  }

  for (const concept of structured.concepts) {
    if (context.concepts.length >= DEFAULT_LIMITS.concepts) break;
    context.concepts.push(concept);
  }

  for (const { name, key, positions } of occurrences.values()) {
    if (context.concepts.length >= DEFAULT_LIMITS.concepts) break;
    if (seen.has(key)) continue;

    // Choose the first occurrence that yields actual content; either a definition or an applicability condition is sufficient.
    let definitionText = '';
    let conditions = '';
    let sectionPath = [];
    let firstSeenMs = null;
    let imagePaths = [];
    for (const from of positions) {
      // Read definitions from the original text so formulas remain intact; use the masked copy only for term matching.
      const definition = definitionFor(text, from);
      // Applicability conditions may appear later in the same paragraph after the first sentence.
      // definitionFor() stops at the first sentence boundary, so search the full paragraph for conditions.
      const paragraph = text.slice(from).split(/\n\s*\n/)[0] || '';
      const conditionMatch = /(?:适用条件|条件)\s*[：:]\s*([^。\n]+)/.exec(paragraph.replace(/\s+/g, ' '));
      const candidateDefinition = definition
        .replace(/(?:适用条件|条件)\s*[：:][^。\n]+/g, '')
        .replace(/[。；;]\s*$/, '')
        .trim()
        .slice(0, 200);
      if (!candidateDefinition && !conditionMatch) continue;
      definitionText = candidateDefinition;
      conditions = conditionMatch ? conditionMatch[1].trim().slice(0, 200) : '';
      sectionPath = sectionPathAt(text, from);
      firstSeenMs = sourceMsAt(text, from);
      // Include an adjacent image paragraph because classroom board/slide figures are usually separate Markdown paragraphs.
      imagePaths = imagePathsIn(paragraphAround(text, from) + '\n\n' + imageParagraphsAfter(text, from));
      break;
    }
    seen.add(key);

    /*
     * @invariant Retain detected terms even when definition/conditions are empty.
     * @owner Rebuild records source facts; note/study-units.js decides card eligibility.
     * @evidence E1 audit: 17 of 25 bold terms lacked both section and definition.
     */
    context.concepts.push({
      conceptId: rebuiltEntityId('concept', courseId, sectionPath, name),
      name,
      definitionSummary: definitionText,
      conditions,
      sectionPath,
      sectionId: rebuiltSectionId(sectionPath),
      sectionTitle: sectionPath[sectionPath.length - 1] || '',
      parentConceptId: '',
      evidenceRefs: [],
      imagePaths,
      firstSeen: 'rebuilt',
      lastSeen: 'rebuilt',
      firstSeenMs,
      lastSeenMs: firstSeenMs,
    });
  }

  for (const { expression, position, end, sectionPath } of formulas.values()) {
    if (context.formulas.length >= DEFAULT_LIMITS.formulas) break;
    const firstSeenMs = sourceMsAt(text, position);
    const metadata = formulaMetadataAround(text, position, end);
    context.formulas.push({
      formulaId: rebuiltEntityId('formula', courseId, sectionPath, expression),
      expression: expression.slice(0, 200),
      conditions: metadata.conditions,
      symbols: metadata.symbols,
      derivation: metadata.derivation,
      sectionPath,
      sectionId: rebuiltSectionId(sectionPath),
      sectionTitle: sectionPath[sectionPath.length - 1] || '',
      parentConceptId: '',
      evidenceRefs: [],
      imagePaths: imagePathsIn(paragraphAround(text, position)),
      firstSeen: 'rebuilt',
      firstSeenMs,
      lastSeenMs: firstSeenMs,
    });
  }

  for (const example of structured.examples) {
    if (context.examples.length >= DEFAULT_LIMITS.examples) break;
    context.examples.push(example);
  }
  rebuildExamples(text, context, courseId);
  /*
   * @role Restore lexical parent-child links after source rebuild.
   * @invariant Link only an existing name-prefix candidate separated by a connector.
   * @safety Ambiguous or semantic relationships remain unlinked.
   */
  linkParentConceptNames(context);
  resolveParentConceptIds(context);
  return context;
}

function validateContext(context) {
  if (!context || typeof context !== 'object') throw new Error('context 缺失');
  for (const key of ['concepts', 'formulas', 'examples', 'conclusions', 'recentSegments']) {
    if (!Array.isArray(context[key])) throw new Error(`context.${key} 必须是数组`);
  }
  return context;
}

module.exports = {
  DEFAULT_LIMITS,
  emptyContext,
  applyDelta,
  buildContextView,
  buildTitleTree,
  formatTitleTree,
  rebuildFromMarkdown,
  validateContext,
  upsertConcept,
  upsertFormula,
  upsertExample,
  resolveParentConceptIds,
  requireNonEmptyString,
};
