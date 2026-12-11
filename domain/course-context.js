'use strict';

/**
 * @role Maintain the rebuildable course concept/formula/example context.
 * @flow Evidence-checked delta → context index → token-bounded prompt view.
 * @invariant Markdown is source of truth; reject deltas without evidence refs.
 * @boundary Pure module: no Obsidian, DOM, network or note writes.
 */

const { requireNonEmptyString } = require('../contracts');
const { createHash } = require('node:crypto');

/** 每类条目的字符预算，防止索引无限膨胀。 */
const DEFAULT_LIMITS = Object.freeze({
  concepts: 80,
  formulas: 60,
  examples: 40,
  conclusions: 40,
  recentSegments: 5,
  maxChars: 2400,
  // 前文正文的字符预算。给太多会挤掉证据，给太少模型看不出"这段讲过了"。
  // 约 1200 字足够覆盖 2–3 个完整段落，同时不压过证据本身。
  recentBodyChars: 1200,
  // 已有章节清单只列标题，取最近 12 个足够覆盖一节视频的章节数；
  // 不设更小是因为"该续写哪个"往往要回看前两三个标题。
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

    // 候选父概念：名字是子名前缀，且紧接分隔符（不是任意字符）。
    const candidates = concepts.filter((parent) => {
      if (parent === child) return false;
      const parentName = String(parent.name || '').trim();
      if (!parentName || parentName.length >= childName.length) return false;
      if (!childName.startsWith(parentName)) return false;
      return separators.test(childName.slice(parentName.length));
    });

    // 取最长匹配（「电感的自感系数」应挂到「电感」而不是更短的「电」类前缀）。
    if (!candidates.length) continue;
    const longest = candidates.reduce((a, b) => (String(b.name).length > String(a.name).length ? b : a));
    const sameLength = candidates.filter((c) => String(c.name).length === String(longest.name).length);
    if (sameLength.length !== 1) continue;
    // 同名跨章节会让 resolveParentConceptIds 无法唯一确定，这里先不填，
    // 交给它按"必须唯一"的规则处理。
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


/** 公式去重按表达式归一化；同一表达式不同适用条件视为同一条并合并条件。 */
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
 * 例题支持跨片段续写：同一个 exampleId 的 delta 视为继续，
 * 更新 currentStep 而不是新建一条。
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
/** 每节最多渲染 6 条（概念/公式/例题合计）；超出只报数量，不删数据。 */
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
 *   created from sectionPath; unmatched items go to “（未归入现有章节）”, never a guessed parent.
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
    // h2 分章与 h3 小节混写时，重建路径可能比标题树多一层；只按最后一个标题找最近节点。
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
  // 重建出的题干可能带换行与"例题："前缀；标题树是一行一项，显示前先压平。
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
  // 同名标题可能出现在多个父节点下：先认完整路径，找不到才退回最后一个同名节点。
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

/** 预算只够保留当前章节时，输出从根到当前节点的标题路径（不含条目）。 */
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
    // 当前章节先锁定；其余章节从最新往回加，加不下就不加。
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
  // 无当前章节时保持旧行为：从最早处逐个丢，直到"省略标记 + 保留内容"装进预算。
  while (kept.length > 1 && render().length > maxChars) kept.shift();
  let text = render();
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n…（标题树已截断）`;
  }
  return text;
}

/**
 * @role Build the token-bounded prompt context.
 * @budget 默认（titleTree=false）：概念/公式/例题 + 最多 12 个章节标题；
 *   titleTree=true：上述清单被标题树取代，maxChars 不生效，
 *   长度由 treeBudget（标题树）与 recentBudget（最近正文）分别约束。
 * @invariant Recent body text belongs to the caller; section titles prevent duplicate headings.
 * @option titleTree 默认关闭，保持既有调用方（旧测试/评测）的输出形状。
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
      // 只列标题，不带正文：模型需要的是"这些主题已经建过节"，不是内容摘要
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

    // Markdown 重建无法可靠判断一道例题在课堂里是否已经完全讲完；
    // 因此不能把 status=open 当成"未完成"，也不能漏掉已标记 completed 的历史步骤。
    // 这里统一列出题干与已写步骤，只提供去重依据，不替模型判断本段是否有新步骤。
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

  // 前文正文摘录：只给"最近写了什么"，让模型知道哪些例题已经完整讲过。
  // 只给结构化索引（概念/公式名单）不够——模型看得见"例题2"在册，
  // 却不知道上一段已经把"选高斯面→算通量"写完了，于是又讲一遍。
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

  // titleTree 模式下标题树与最近正文各有独立预算，不能再从整段开头切，
  // 否则会先丢掉"当前章节/标题树"——那正是续写判断最需要的部分。
  if (!options.titleTree && text.length > maxChars) {
    // 超预算时从最旧的概念/公式开始丢，优先保住当前章节与未完成例题。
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

/** 结构词：在课程笔记里是段落小标题或元信息，本身没有可考内容。 */
const STRUCTURAL_TERMS = new Set([
  '结论', '小结', '总结', '定义', '定义式', '公式', '条件', '适用条件', '前提',
  '说明', '注意', '备注', '例', '例题', '题目', '解', '解答', '分析', '思路',
  '要点', '关键', '重点', '难点', '易错点', '背景', '物理背景', '原理', '推导',
  '步骤', '方法', '性质', '特点', '应用', '区别', '联系', '对比', '补充',
  // 元信息：笔记开头的说明文字，描述这篇笔记本身而不是知识
  // （真实笔记里"课程主题""适用场景"曾被收成概念，产出"课程主题是什么？"这类垃圾卡）
  '课程主题', '课程信息', '课程基本信息', '适用场景', '适用范围', '基本信息',
  '核心知识点', '知识点', '考点', '复习笔记', '学习目标', '摘要', '概览',
]);

/** 元信息小标题的形态：命中其一就不作为概念。 */
const META_NAME_RE = /(?:基本信息|课程主题|适用场景|学习目标|复习笔记|知识点清单|本章预期)/;

/** 时间戳形态：`11:11`、`1:02:03` —— 插件的条目头，不是概念。 */
const TIMESTAMP_RE = /^\d{1,3}(?::\d{1,2}){1,2}$/;

/** 去掉行内公式与行内代码，避免里面的 `**`、`$` 干扰术语与段落判断。 */
function stripInlineMath(text) {
  return String(text || '')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\$[^$\n]*\$/g, ' ');
}

/** 去掉所有 Markdown 强调标记，避免 `**` 残留在术语名里。 */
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
  // 纯数字/标点：不是术语
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(raw)) return false;
  // 论述式片段：以动词/副词短语开头，是"一句话"而不是"一个术语"
  if (/^(?:要求|需要|应当|应该|可以|必须|一共有|只有|如果|当|由于|为了|注意|记住|老师)/.test(raw)) return false;
  // 半句话：以虚词结尾
  if (/[的了呢吗吧啊]$/.test(raw)) return false;
  // 被行内公式切断的残片：`只有 方向的分量`（中间有空格且两侧不成词）
  if (/[\u4e00-\u9fa5]\s+[\u4e00-\u9fa5]/.test(raw) && raw.length > 6) return false;

  /*
   * 以下四条来自真实课程笔记的实测（隔离库 `课程/E1 首次播放.md`，
   * 7257 字符生成 18 张卡，其中 6 张不可用）。
   *
   * 判据一致：**宁可少一张卡，也不出一张答非所问的卡**。
   */

  // 1) 整句论断：`积分积出来的就是电荷`、`保守性就意味着旋度为零`。
  //    加粗在课堂笔记里也用于强调结论，那种加粗不是术语。
  if (/就是|意味着|等于|称为|叫做|表明|说明|可见|换言之/.test(raw)) return false;
  // 关系句式：`电场强度的散度只与该点的体电荷密度有关`、`A 与 B 成正比`。
  // 这类是被强调的结论，不是可命名的概念。
  if (/只与|仅与|均与|都与|成正比|成反比|与.+有关|与.+无关/.test(raw)) return false;

  // 2) 章节标题被当成术语：`2.3 标量电位和电偶极子`。
  //    笔记里 `### 2.3 标题` 的编号会跟着标题进正文加粗。
  if (/^\s*[\d一二三四五六七八九十]+(?:\.\d+)*\s/.test(raw)) return false;
  if (/^(?:第\s*[\d一二三四五六七八九十]+\s*[章节讲部分])/.test(raw)) return false;

  // 3) 动作短语：`远场条件下作泰勒展开`、`利用高斯定理求解`。
  //    动词在中间，术语不会这样写。
  if (/(?:作|做|进行|利用|借助|代入|求解|计算|推导|展开|化简|整理)(?:泰勒|高斯|积分|微分|近似|展开|计算|求解)?$/.test(raw)) return false;

  // 4) 被截断的残片：`保守的或`（原文是"保守的或无旋的"）。
  //    以连词/介词结尾说明后面还有字被切掉了。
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
 * @exception "已知" is valid only when the sentence contains a conclusion/definition clause.
 * @invariant Prefer an empty definition to a misleading answer.
 */
function looksLikeDefinition(text) {
  const s = String(text || '').replace(/\s+/g, '').trim();
  if (s.length < 8) return false;
  // 以标点开头 = 断句残片（"；如果是…"、"的。这意味着…"）
  if (/^[；;，,。、）)】」』的]/.test(s)) return false;
  // 以连接词开头 = 别人的后半句
  if (/^(?:和|与|及|或|并且|而且|但是|而是)/.test(s)) return false;
  // 题干 / 续句 / 动作句
  if (/^(?:求|设|解|试|请|——|--|—|所以|因此|于是|则|把|将|令|代入|利用|根据|通过|借助)/.test(s)) return false;
  /*
   * `已知…` 要分两种（真机实测）：
   *   - 题干：`已知 q=2C，求 2m 处 E` —— 是求解任务的开始；
   *   - 定义：`已知一个面上所有点的电场强度，积分加起来得到的就是总电荷量` ——
   *     是「高斯定律」正文，含"得到/可知/就是/则"这类结论词。
   * 曾把两种一律拒绝，导致高斯定律这张核心卡被整条丢掉。
   */
  if (/^已知/.test(s)) {
    const hasConclusion = /得到|可得|可知|就是|因此|则|等于|成立/.test(s);
    if (!hasConclusion) return false;
  }
  // 讲解口吻：不是"X 是/指/表示/定义为"这类判断，而是转述老师说了什么
  if (/^(?:老师|画面|板书|视频|这里|接下来|下面|我们|大家)/.test(s)) return false;
  // 断句特征：以"的。"之类的残尾开头已拦；再拦"…为。"这种只剩虚词
  if (/^(?:画面上的|就是|也就是|这是)/.test(s)) return false;
  // 讲解口吻的转述：`老师说…`、`并说明后面会讲到…`、`在讲这两个概念之前…`
  // 这类句子描述"课堂发生了什么"，不是知识本身。
  if (/^(?:并说明|并指出|并强调|接着说|然后说|顺便|此处|这里|上面|之前)/.test(s)) return false;
  /*
   * 讲解口吻的转述：只在该词**出现在开头**时才拒绝。
   *
   * 曾经是"含 `强调/提到` 且长度 > 20 就拒绝"，那会误杀真实定义：
   * 课堂定义句常在结尾带一句提示——
   *   `如果已知一个面上所有点的电场强度…得到的就是总电荷量——老师强调，这里要记住…`
   * 前半是有效定义，后半是提醒。因为整句含"强调"就把整条丢掉，
   * 等于把「高斯定律」这种核心概念整张卡删掉（真机实测确实发生了）。
   *
   * 判据应是"这句话是不是在转述老师说了什么"，而不是"句子里有没有这个词"。
   */
  if (/^(?:说这是|会讲到|先提出|强调|提到)/.test(s)) return false;
  if (/^(?:并说明|并指出|并强调)/.test(s)) return false;
  /*
   * 课堂叙述：讲的是"老师怎么讲"，不是"这个知识是什么"。
   *
   * 真机实测（`课程/E1 首次播放.md`）：
   *   `在讲这两个概念之前，老师先提出**静电场的保守性**，说这是大家很熟悉的概念，
   *    于是直接给结论：**保守性就意味着旋度为零**`
   * 这条被当成了「标量电位和电偶极子」的定义——它连主语都不是那个概念。
   *
   * 判据：以"在讲/讲到/回到/说到/前面提到"开头，或以"老师先/老师又/老师接着"起句。
   */
  if (/^(?:在讲|讲到|回到|说到|前面提到|前面说过|上节课|这节|本节)/.test(s)) return false;
  if (/^老师(?:先|又|接着|再|还|继续|强调|指出|提醒|说)/.test(s)) return false;

  /*
   * 以下两条来自真实课程笔记的实测（18 张卡里的两张坏答案）。
   */

  // 断句残片：`下，这样的处理会带来什么`。
  // 开头是"下，"说明它是上一句被截断的后半截；这种答案背了毫无意义。
  if (/^[，,、；;）)]/.test(s)) return false;
  // 以疑问词结尾：`…会带来什么`、`…是多少`。那是问题不是定义。
  if (/(?:什么|多少|怎样|如何|是否)[？?]?$/.test(s)) return false;

  // 转写注记不是知识：`（字幕作"原厂近似"，应为"远场近似"）`。
  // 这是给校对者看的，不能当复习材料。
  if (/^[（(]\s*(?:字幕|听写|转写|原文|疑为|应为|备注)/.test(s)) return false;
  if (/字幕作|听写作|转写作/.test(s)) return false;

  return true;
}

function definitionFor(text, fromIndex) {
  const inline = definitionAfter(text, fromIndex);
  if (inline) return looksLikeDefinition(inline) ? inline : '';

  // 回退：术语是否位于某个列表项/段首，取该行冒号（或破折号）之后的内容。
  const before = text.slice(0, fromIndex);
  const lineStart = before.lastIndexOf('\n') + 1;
  const lineHead = before.slice(lineStart);
  // 只有"行首到术语之间除了列表符号与空白没别的东西"时才算列表项形态
  if (!/^\s*(?:[-*+]|\d+[.、)])\s*$/.test(lineHead)) return '';

  // 找本行剩余部分（到行尾），取第一个冒号/破折号之后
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
  // 段落边界：空行
  const paragraph = rest.split(/\n\s*\n/)[0] || '';
  const flattened = paragraph
    .replace(/\s+/g, ' ')
    .replace(/^\s*[：:，,。.\-–—]\s*/, '')
    .replace(/^和\s*/, '')
    .trim();
  // 按句末切句；行内公式里的分号不算句末，先遮罩再切。
  const withoutInline = flattened.replace(/\$[^$\n]*\$/g, '\u00a7');
  const sentences = withoutInline.split(/(?<=[。！？!?])/).map((s) => s.trim()).filter(Boolean);
  if (!sentences.length) return '';

  const inlineMath = flattened.match(/\$[^$\n]*\$/g) || [];
  let cursor = 0;
  const restore = (s) => s.replace(/\u00a7/g, () => inlineMath[cursor++] ?? '');

  /*
   * 引导句识别：这类句子只交代"它是某某体系的一部分"，不给出实质内容。
   * 真机实测：第一句就是"是麦克斯韦方程组中非常重要的组成部分之一"。
   *
   * 判据刻意窄：只认"组成部分 / 之一 / 非常重要的"这类不携带定义信息的修饰，
   * 避免把真正的短定义也跳过。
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
  // 全是引导句 → 退回第一句，交给 looksLikeDefinition 判断
  if (!picked) {
    cursor = 0;
    picked = restore(sentences[0]);
  } else if (skippedFiller) {
    // 跳过引导句后，剥掉"它说明的事情是："这类引出从句的尾巴
    picked = picked.replace(/^它?(?:说明|描述|表示|指出)的?(?:事情|内容)?是\s*[：:]\s*/, '');
  }

  picked = picked.trim();
  // 以并列连接词开头说明这是别人的后半句，不是它的定义
  if (/^(?:和|与|及|或|、)/.test(picked)) return '';
  // 以**另一个加粗术语**开头，说明这段解释的是那个词而非当前术语
  if (/^\*\*/.test(picked)) return '';
  // 太短的残句不是定义
  if (picked.replace(/\s+/g, '').length < 8) return '';
  return picked
    .replace(/^[：:，,\s]+/, '')
    /*
     * 裁掉句尾的教学提示：`——老师强调，这里要记住是**总的电荷量**`。
     *
     * 这类尾巴是课堂上的叮嘱，不是定义的一部分。留下的答案背起来更干净。
     * 只从"——"或"，老师"处切，不碰正文里的破折号解释。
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
  out = out.replace(/[：:].*$/, '');   // 副标题不是归属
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
      // h2 是顶层分界，先清空栈（后续 h3/h4 重新压入）。
      // 但「随堂笔记」「课程信息」这类是容器标题，本身不是章节，不能压入。
      //
      // 曾经这里对非「随堂笔记」的 h2 直接 continue：于是用 `## 静电场`
      // 直接分章的课程笔记，章节路径恒为空——概念/公式/例题全部失去章节归属，
      // 同名跨章节还会被当成同一条合并。真实笔记两种写法都存在，必须都认。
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
  // `![[...]]`：内容不能跨行，否则会把后续正文一起吞掉。
  for (const match of source.matchAll(/!\[\[([^\]\n]+)\]\]/g)) accept(match[1]);
  // `![alt](src)`：src 里可能有空格或括号，只取到第一个右括号。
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

/** Recover only example headings that contain distinct question material and recorded solution steps. */
function rebuildExamples(text, context, courseId = '') {
  // 例题在真实笔记里有两种写法，必须都认，否则"课堂讲了三道例题、卡片里一道都没有"：
  //   A. 独立标题：`### 例题1`（本节按标题切块）
  //   B. 正文行内：`例题：已知…，求解…`（本节按行首关键词切块，到下一个标题或下一个例题为止）
  // 只认 A 是本轮修掉的真实缺口：生成器写的多半是 B。
  const headings = /^\s{0,3}(#{3,5})\s+(.+?)\s*$/gm;
  const found = [];
  let match;
  while ((match = headings.exec(text)) !== null) {
    const title = match[2].trim().replace(/\s+#+\s*$/, '');
    if (!/^(?:例题|例|练习题|习题)\s*[\d一二三四五六七八九十百]*(?:[：:、.．-].*)?$/u.test(title)) continue;
    found.push({ depth: match[1].length, title, start: match.index, bodyStart: headings.lastIndex, inline: false });
  }

  // 行内形态：行首「例题/例/练习题/习题」+ 分隔符。刻意不匹配"例如"这类行文词，
  // 那会把讲解句误当成题目。缩进 0–3 与标题规则一致（列表内的例题按缩进算正文）。
  const inlinePattern = /^[ \t]{0,3}(?:例题|练习题|习题)\s*[\d一二三四五六七八九十百]*\s*[：:、.．]\s*(.+)$/gmu;
  while ((match = inlinePattern.exec(text)) !== null) {
    // 已在标题形态里登记的区间不重复计。
    if (found.some((item) => match.index >= item.start && match.index < item.bodyStart)) continue;
    found.push({
      depth: 6, // 行内例题没有标题层级：只能被下一个标题截断，不会被下一个"更低级标题"截断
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
    // 两种形态都以"下一个标题"或"下一道行内例题"为界。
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

  // 独立公式块：$$ ... $$。取块内容本身，不做数学化简。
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

  // 术语必须在"剥掉公式与行内代码"的副本里找：行内公式里的 `**`、
  // `$...$` 会把一个术语切成两半（真实笔记里 `**电位移矢量 $\vec{D}$**` 曾变成
  // 名字带 `$` 的怪东西）。剥离只替换为等长空格，索引位置保持一致。
  const masked = text
    .replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length))
    .replace(/\$\$[\s\S]*?\$\$/g, (m) => ' '.repeat(m.length))
    .replace(/\$[^$\n]*\$/g, (m) => ' '.repeat(m.length));

  // 折叠多余空白：遮罩把公式换成等长空格，术语名里会留下长串空格
  const bold = /\*\*([^*\n]{2,24})\*\*/g;
  let match;
  const seen = new Set();
  // 术语可能在正文里出现多次，**只有第一次**带定义（真实笔记：`自由电荷` 先出现在
  // 并列句里取不到定义，之后才有 `- **自由电荷**：…` 的正式定义）。
  // 因此先收集同一个术语的所有出现位置，再取第一个能拿到定义/条件的位置。
  //
  // 分组键必须带章节：同一个词在不同章节各教一次（"电势"在静电场与电介质各出现）
  // 是两处独立的知识点，合成一条会让后一章的内容丢失、卡片也失去章节归属。
  // 这与公式分支的 `expression + sectionPath` 键、以及 applyDelta 的
  // `name + sectionPath` 键保持同一语义；同一章节内的重复定义才合并。
  const occurrences = new Map();
  while ((match = bold.exec(masked)) !== null) {
    const name = stripEmphasis(match[1]).replace(/\s{2,}/g, ' ').trim();
    if (!isConceptName(name)) continue;
    const nameKey = keyOf(name.replace(/\$[^$]*\$/g, ''));
    if (!nameKey) continue;
    const from = match.index + match[0].length;
    // 分组键用**去重键**而不是原始标题：转录会把同一节写成
    // `2.3 标量电位和电偶极子` 与 `2.3 标量电位和电偶极子：…` 两个变体，
    // 用原文分组会让同一个概念在"两个章节"下各出一张卡。
    // 显示名仍用原始标题（见 sectionPathAt）。
    const sectionKey = sectionPathAt(text, from).map(sectionDedupeKey).map(keyOf).join('/');
    const key = `${nameKey}\u0000${sectionKey}`;
    if (!occurrences.has(key)) occurrences.set(key, { name, key, positions: [] });
    occurrences.get(key).positions.push(from);
  }

  for (const { name, key, positions } of occurrences.values()) {
    if (context.concepts.length >= DEFAULT_LIMITS.concepts) break;
    if (seen.has(key)) continue;

    // 在所有出现处里挑"第一个真的取到内容"的：定义与条件二选一有其一即可。
    let definitionText = '';
    let conditions = '';
    let sectionPath = [];
    let firstSeenMs = null;
    let imagePaths = [];
    for (const from of positions) {
      // 定义必须从**原文**取（公式要保留）；只有术语名从遮罩副本里取。
      const definition = definitionFor(text, from);
      // 适用条件常写在定义句**之后**的同一段里（"…面积分。适用条件：需明确面法向方向。"）。
      // definitionFor 只取到第一个句末，因此条件必须从整段里找，否则会丢。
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
      // 定义段落 + 紧邻的图片段落：真实笔记里板书图几乎总是单独成段。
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
