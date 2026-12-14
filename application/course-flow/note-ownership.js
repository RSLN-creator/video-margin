'use strict';

/**
 * Block ownership for generated notes.
 *
 * Generated blocks use HTML comments, which Obsidian hides in reading view.
 * Everything outside blocks belongs to the user and is preserved byte-for-byte.
 * A generated block whose rendered content no longer matches the ledger hash
 * becomes user-owned and is never overwritten without explicit confirmation.
 */

const { createHash } = require('node:crypto');

const OPEN_RE = /^<!--\s*vm:block\s+([A-Za-z0-9._:-]+)(?:\s+v\w+)?\s*-->$/;
const CLOSE_RE = /^<!--\s*\/vm:block\s*-->$/;

function normalize(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\s+$/g, '');
}

function hashContent(text) {
  return createHash('sha256').update(normalize(text).replace(/^\s+|\s+$/g, '')).digest('hex');
}

function parseNote(raw) {
  const source = String(raw ?? '').replace(/\r\n/g, '\n');
  const lines = source.split('\n');
  const nodes = [];
  let textBuffer = [];
  const flushText = () => {
    if (textBuffer.length) {
      nodes.push({ type: 'text', raw: textBuffer.join('\n') });
      textBuffer = [];
    }
  };
  for (let index = 0; index < lines.length; index += 1) {
    const open = OPEN_RE.exec(lines[index].trim());
    if (!open) {
      textBuffer.push(lines[index]);
      continue;
    }
    const id = open[1];
    let end = -1;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (CLOSE_RE.test(lines[cursor].trim())) { end = cursor; break; }
    }
    if (end < 0) {
      // An unterminated marker is malformed user-visible text; keep it untouched.
      textBuffer.push(lines[index]);
      continue;
    }
    flushText();
    nodes.push({
      type: 'block',
      id,
      open: lines[index],
      close: lines[end],
      content: lines.slice(index + 1, end).join('\n'),
    });
    index = end;
  }
  flushText();
  return { nodes, blocks: nodes.filter((node) => node.type === 'block') };
}

function renderBlock(id, content) {
  return `<!-- vm:block ${id} -->\n${normalize(content).replace(/^\n+/, '')}\n<!-- /vm:block -->`;
}

function emptyLedger(notePath = '') {
  return { schemaVersion: 1, notePath, revision: 0, lastPublishedHash: null, blocks: {} };
}

function defaultLedger(raw, notePath = '') {
  return raw && typeof raw === 'object' && raw.schemaVersion === 1 ? JSON.parse(JSON.stringify(raw)) : emptyLedger(notePath);
}

/**
 * Compose a new note text from target generated blocks.
 *
 * @returns {{text:string, ledger:object, changed:boolean, pendingConfirm:string[],
 *            userOwnedKept:string[], rendered:string[], removed:string[]}}
 */
function composeNote({ raw = '', targetBlocks = {}, ledger: inputLedger = null, notePath = '', allowReplaceUserOwned = [], stage = 'draft' } = {}) {
  const ledger = defaultLedger(inputLedger, notePath);
  ledger.notePath = notePath || ledger.notePath || '';
  const parsed = parseNote(raw);
  const replaceUser = new Set(Array.isArray(allowReplaceUserOwned) ? allowReplaceUserOwned : []);
  const targets = new Map(Object.entries(targetBlocks).map(([id, content]) => [id, normalize(content)]));
  const seen = new Set();
  const out = [];
  const pendingConfirm = [];
  const userOwnedKept = [];
  const rendered = [];
  const removed = [];
  const nextBlocks = {};

  const keepNode = (node, ownership) => {
    seen.add(node.id);
    nextBlocks[node.id] = {
      ownership,
      hash: hashContent(node.content),
      generatedHash: ledger.blocks[node.id]?.generatedHash || null,
      stage: ledger.blocks[node.id]?.stage || 'draft',
    };
    out.push({ type: 'raw', raw: `${node.open}\n${node.content}\n${node.close}` });
    if (ownership === 'user') {
      userOwnedKept.push(node.id);
      const target = targets.get(node.id);
      if (stage === 'final' && ledger.blocks[node.id]?.stage !== 'final'
        && target !== undefined && hashContent(target) !== hashContent(node.content)) pendingConfirm.push(node.id);
    }
  };

  for (const node of parsed.nodes) {
    if (node.type === 'text') {
      out.push({ type: 'raw', raw: node.raw });
      continue;
    }
    if (seen.has(node.id)) {
      // Duplicate generated ids are ambiguous; keep as user text rather than deleting.
      out.push({ type: 'raw', raw: `${node.open}\n${node.content}\n${node.close}` });
      continue;
    }
    const prior = ledger.blocks[node.id];
    const currentHash = hashContent(node.content);
    let ownership = prior?.ownership === 'user' ? 'user' : 'plugin';
    if (ownership === 'plugin' && (!prior || (prior.hash !== currentHash))) {
      // No prior record means this wasn't written by us (or ledger lost); do not touch it.
      if (!prior) ownership = 'user';
      else ownership = 'user';
    }
    if (ownership === 'user' && replaceUser.has(node.id) && targets.has(node.id)) {
      const target = targets.get(node.id);
      const generatedHash = hashContent(target);
      out.push({ type: 'raw', raw: renderBlock(node.id, target) });
      nextBlocks[node.id] = { ownership: 'plugin', hash: generatedHash, generatedHash, stage };
      rendered.push(node.id);
      continue;
    }
    if (ownership === 'user') {
      keepNode(node, 'user');
      continue;
    }
    if (!targets.has(node.id)) {
      removed.push(node.id);
      continue;
    }
    const target = targets.get(node.id);
    const generatedHash = hashContent(target);
    if (generatedHash === currentHash) {
      nextBlocks[node.id] = { ownership: 'plugin', hash: generatedHash, generatedHash, stage };
      out.push({ type: 'raw', raw: `${node.open}\n${node.content}\n${node.close}` });
      seen.add(node.id);
      rendered.push(node.id);
      continue;
    }
    out.push({ type: 'raw', raw: renderBlock(node.id, target) });
    nextBlocks[node.id] = { ownership: 'plugin', hash: generatedHash, generatedHash, stage };
    seen.add(node.id);
    rendered.push(node.id);
  }

  // Insert new generated blocks before trailing user text that follows the last
  // existing generated block; otherwise append at the end after existing text.
  const presentIds = new Set(parsed.blocks.map((node) => node.id));
  // A block that was rendered before and is now absent was deleted by the user.
  // Remember that deletion and never resurrect it on the next draft/final render.
  for (const id of Object.keys(ledger.blocks)) {
    if (!presentIds.has(id) && targets.has(id)) {
      nextBlocks[id] = { ...ledger.blocks[id], ownership: 'user', hash: ledger.blocks[id].hash };
    }
  }
  const missing = [...targets.keys()].filter((id) => !seen.has(id) && !presentIds.has(id) && !ledger.blocks[id]);
  if (missing.length) {
    let insertAt = out.length;
    const lastBlockIndex = out.map((node, i) => (node.type === 'raw' && /^<!--\s*vm:block\s+/.test(node.raw) && !/^<!--\s*\/vm:block/.test(node.raw) ? i : -1)).filter((i) => i >= 0).pop();
    if (lastBlockIndex !== undefined && lastBlockIndex >= 0) {
      insertAt = lastBlockIndex + 1;
      while (insertAt < out.length && out[insertAt].type === 'raw' && /^<!--\s*vm:block\s+/.test(out[insertAt].raw)) insertAt += 1;
    }
    const newNodes = missing.map((id) => {
      const target = targets.get(id);
      const generatedHash = hashContent(target);
      nextBlocks[id] = { ownership: 'plugin', hash: generatedHash, generatedHash, stage };
      rendered.push(id);
      return { type: 'raw', raw: renderBlock(id, target) };
    });
    if (insertAt === out.length) {
      // Remove trailing empty line duplicates only at join boundaries.
      out.push(...newNodes);
    } else {
      out.splice(insertAt, 0, ...newNodes);
    }
  }

  // Preserve ledger ownership records only for ids still present or user-owned kept.
  for (const node of parsed.blocks) {
    if (!nextBlocks[node.id] && ledger.blocks[node.id]?.ownership === 'user' && seen.has(node.id)) {
      nextBlocks[node.id] = ledger.blocks[node.id];
    }
  }

  // Preserve user text outside generated blocks byte-for-byte apart from the
  // final newline. Generated blocks carry their own canonical spacing.
  let text = out.map((node) => node.raw).join('\n').replace(/\s+$/g, '') + '\n';
  const before = normalize(raw);
  const after = normalize(text);
  const changed = before !== after;
  if (changed || !ledger.lastPublishedHash) {
    ledger.revision = (Number(ledger.revision) || 0) + 1;
    ledger.lastPublishedHash = hashContent(text);
  }
  ledger.blocks = nextBlocks;
  return { text, ledger, changed, pendingConfirm, userOwnedKept, rendered, removed };
}

/** Mark explicitly confirmed user blocks as replaceable for the next compose call. */
function markUserBlocksConfirmed(ledger, ids) {
  const next = defaultLedger(ledger);
  for (const id of Array.isArray(ids) ? ids : []) {
    if (next.blocks[id]) next.blocks[id].ownership = 'user-confirmed';
  }
  return next;
}

module.exports = { parseNote, renderBlock, composeNote, hashContent, normalize, emptyLedger };
