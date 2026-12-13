'use strict';

/**
 * Image embedding: turn the model's visual requests into real `![[...]]` references.
 *
 * This module is a pure string-and-data layer. It connects `visualRequests` (the model's statement that an image is needed here)
 * to persisted visual assets (files actually written by the application) and inserts image references into the body.
 *
 * Data flow:
 *   draft.markdown + draft.visualRequests + persisted assets
 *     -> resolveRequests() matches requests to assets by evidence ID and topic
 *     -> insertImages() inserts the reference and caption after the corresponding paragraph
 *     -> return the updated body (still committed through MarkdownAssembler's append-only path)
 *
 * Invariants:
 *   - **Only the application supplies paths.** Never treat a string returned by the model as a file path (specification §5.2).
 *     This module accepts only asset IDs in the `sha256-xxxx` form or validated visual IDs,
 *     and never interpolates model-provided strings into `![[...]]`.
 *   - **Never reference an asset that has not been persisted.** Check `assetStore.has(path)` before insertion;
 *     if the asset is missing, convert the request to a missing-image marker instead of leaving a broken link.
 *   - Do not insert the same image twice. Deduplicate by assetId already present in the body, not by comparing path strings.
 *   - Insert images only within **the newly generated segment**. Never modify existing lines,
 *     so MarkdownAssembler's check that historical lines remain unchanged and in order continues to hold.
 *   - Do not require Obsidian, access the DOM, or perform network requests.
 */

const { VISUAL_SOURCE } = require('../contracts');

/** Allowed image extensions; keep them aligned with formats Obsidian can render directly. */
const IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif']);

/**
 * Convert an asset path into an Obsidian embed reference.
 *
 * Use `![[relative/path]]` instead of `![](relative/path)`:
 *   Obsidian resolves the vault-relative path, so moving the vault or changing devices does not break it;
 *   standard Markdown resolves paths relative to the current file, so moving the note would break the links.
 * This matches the existing convention in user notes (for example, `![[Video Notes/_assets/...]]`).
 */
function toEmbed(path) {
  const clean = String(path || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean) return '';
  return `![[${clean}]]`;
}

/** Check whether an extension is renderable. Compare lowercase values so `.PNG` is accepted. */
function isRenderableImage(path) {
  const ext = String(path || '').split('.').pop().toLowerCase();
  return IMAGE_EXTENSIONS.includes(ext);
}

/**
 * Match visual requests to assets.
 *
 * Matching priority, from strongest to weakest:
 *   1. `sourceEvidenceRefs` matches the asset's `evidenceId` — strongest evidence that it is the exact frame.
 *   2. `sourceInterval` contains the asset's `atMs` — the problem's time window, useful when the model lacks an exact evidence ID.
 *   3. `relatedTopic` exactly matches the asset's `topicKey` — binding for external assets during resolution.
 *   4. `relatedTopic` shares a term with the asset's `alt` — a weak match for legacy video crops.
 * Do not use semantic similarity; that would require a model, while this layer must remain deterministic and testable.
 *
 * @returns {{matched: Array, unmatched: Array}}
 */
function resolveRequests(requests, assets) {
  const list = Array.isArray(requests) ? requests : [];
  const pool = Array.isArray(assets) ? assets : [];
  const used = new Set();
  const matched = [];
  const unmatched = [];

  for (const request of list) {
    if (!request || typeof request !== 'object') continue;
    const refs = Array.isArray(request.sourceEvidenceRefs) ? request.sourceEvidenceRefs : [];

    // Tier 1: exact evidence-ID match.
    let hit = pool.find((asset) => !used.has(asset.visualId)
      && asset.evidenceId
      && refs.includes(asset.evidenceId));

    // Tier 2: question time window. Without an exact evidence ID, choose the asset whose atMs falls within the interval and is closest to its midpoint.
    if (!hit && request.sourceInterval) {
      const { startMs, endMs } = request.sourceInterval;
      if (Number.isInteger(startMs) && Number.isInteger(endMs) && endMs >= startMs) {
        const mid = (startMs + endMs) / 2;
        hit = pool
          .filter((asset) => !used.has(asset.visualId)
            && Number.isInteger(asset.atMs)
            && asset.atMs >= startMs
            && asset.atMs <= endMs)
          .sort((a, b) => Math.abs(a.atMs - mid) - Math.abs(b.atMs - mid))[0];
      }
    }

    // Tier 3: topicKey assigned to an external asset during resolution; this does not depend on the image-title language.
    if (!hit && request.relatedTopic) {
      const topic = String(request.relatedTopic).trim();
      hit = pool.find((asset) => !used.has(asset.visualId)
        && asset.relatedTopic
        && asset.relatedTopic === topic);
    }

    // Tier 4: topic-term match for legacy video crops (weak match only).
    if (!hit && request.relatedTopic) {
      const topic = String(request.relatedTopic).trim();
      hit = pool.find((asset) => !used.has(asset.visualId)
        && asset.alt
        && topic
        && (asset.alt.includes(topic) || topic.includes(asset.alt)));
    }

    if (hit) {
      used.add(hit.visualId);
      matched.push({ request, asset: hit });
    } else {
      unmatched.push({
        request,
        reason: refs.length
          ? `本段没有与证据 ${refs.join('、')} 对应的已落盘图片`
          : (request.sourceInterval
            ? '题目时间窗内没有已落盘图片'
            : '这条视觉需求没有指明来源证据或时间窗，无法解析到具体图片'),
      });
    }
  }

  return { matched, unmatched };
}

/**
 * Insert images into the note body.
 *
 * Insertion strategy: use visualRequests.relatedTopic to find the most credible knowledge paragraph in the new content,
 * and place the image after that paragraph. Append it to the end of the segment only when no sufficiently reliable lexical anchor exists.
 * This is conservative lexical matching, not full semantic understanding. When relevance is uncertain, append rather than guess the wrong knowledge association.
 *
 * @param {object} input
 * @param {string} input.markdown Body of the current segment
 * @param {Array<{asset:object, request:object}>} input.matched Matched image assets
 * @param {object} [options]
 * @param {(path:string) => Promise<boolean>} [options.exists] Asset-existence check
 * @param {string[]} [options.existingAssetIds] Additional known asset IDs (for example, from the existing note body)
 */
function stripMarkdownForAnchor(value) {
  return String(value || '')
    .replace(/!\[\[[^\]]+\]\]/g, ' ')
    .replace(/\$\$?[\s\S]*?\$\$?/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[>#*_~`|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function topicTerms(value) {
  const text = String(value || '').toLowerCase();
  const latin = text.match(/[a-z][a-z0-9_-]{1,}/g) || [];
  const cjkBlocks = (text.match(/[\u4e00-\u9fff]{2,}/g) || [])
    .map((part) => part.replace(/^(?:本段|当前|相关|关于|对于|根据)/, '')
      .replace(/(?:示意图|结构图|电路图|知识点|相关内容|的应用|的分析|应用|分析|示意|图示|内容)$/, ''))
    .filter((part) => part.length >= 2);
  const cjkBigrams = cjkBlocks.flatMap((part) => {
    const pairs = [];
    for (let i = 0; i < part.length - 1; i += 1) pairs.push(part.slice(i, i + 2));
    return pairs;
  });
  return [...new Set([...latin, ...cjkBigrams])];
}

/**
 * Find the best paragraph for a visual request using its related topic.
 * This is a conservative lexical anchor, not a claim of full semantic understanding.
 */
function findVisualAnchor(markdown, request) {
  const topic = String(request?.relatedTopic || '').trim().toLowerCase();
  if (!topic) return -1;
  const blocks = String(markdown || '').split(/\n\s*\n/);
  const terms = topicTerms(topic);
  let bestIndex = -1;
  let bestScore = 0;

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i].trim();
    if (!block) continue;
    const plain = stripMarkdownForAnchor(block);
    if (!plain) continue;
    if (plain.includes(topic)) {
      const score = 1000 + topic.length;
      if (score > bestScore) { bestScore = score; bestIndex = i; }
      continue;
    }

    const matched = terms.filter((term) => plain.includes(term));
    const latinMatches = matched.filter((term) => /^[a-z]/i.test(term));
    const cjkMatches = matched.filter((term) => /[\u4e00-\u9fff]/.test(term));
    const uniqueLatin = latinMatches.find((term) => (plain.match(new RegExp(term, 'g')) || []).length === 1);
    const enoughEvidence = matched.length >= 3
      || (latinMatches.length >= 1 && cjkMatches.length >= 1)
      || Boolean(uniqueLatin);
    if (!enoughEvidence) continue;

    const score = latinMatches.length * 5 + cjkMatches.length + Math.min(block.length / 500, 1);
    if (score > bestScore) { bestScore = score; bestIndex = i; }
  }

  return bestIndex;
}

/** Place the image at its matching knowledge paragraph; append only when no anchor is credible. */
function insertAfterVisualAnchor(markdown, block, request) {
  const blocks = String(markdown || '').split(/\n\s*\n/);
  const anchor = findVisualAnchor(markdown, request);
  if (anchor < 0) return appendParagraph(markdown, block);
  const next = anchor + 1;
  // Images for the same anchor are kept in one Markdown paragraph and can flow side by side.
  if (blocks[next] && blocks[next].includes('![[')) {
    blocks[next] = blocks[next].trim() + ' ' + block;
  } else {
    blocks.splice(next, 0, block);
  }
  return blocks.join('\n\n');
}

/**
 * Insert verified assets into the new draft, adjacent to the paragraph they support.
 * Existing-note assets are skipped silently: they already fulfil the visual slot.
 */
async function insertImages({ markdown, matched = [] }, { exists = null, existingAssetIds = [] } = {}) {
  let text = String(markdown || '');
  if (!text.trim() || !matched.length) {
    return { markdown: text, inserted: [], skipped: [] };
  }

  const existingInNote = new Set(Array.isArray(existingAssetIds) ? existingAssetIds : []);
  const already = new Set([...existingInNote, ...existingAssetIdsIn(text)]);
  const inserted = [];
  const skipped = [];

  for (const item of matched) {
    const asset = item?.asset;
    if (!asset || !asset.path) {
      skipped.push({ asset, reason: '资产缺少路径' });
      continue;
    }
    if (!isRenderableImage(asset.path)) {
      skipped.push({ asset, reason: '不是可渲染的图片类型：' + asset.path });
      continue;
    }
    if (asset.assetId && existingInNote.has(asset.assetId)) {
      skipped.push({ asset, reason: '同一图片已在已有笔记中' });
      continue;
    }
    if (asset.assetId && already.has(asset.assetId)) {
      skipped.push({ asset, reason: '同一图片已在本段插入过' });
      continue;
    }
    if (typeof exists === 'function') {
      const present = await exists(asset.path).catch(() => false);
      if (!present) {
        skipped.push({ asset, reason: '图片不在磁盘上：' + asset.path });
        continue;
      }
    }

    const embed = toEmbed(asset.path);
    if (!embed) {
      skipped.push({ asset, reason: '路径为空，无法生成引用' });
      continue;
    }

    // Keep alt text in provenance and diagnostics. Do not repeat long descriptions in the visible note
    // when the labels are already visible in the image.
    // External images still require visible source and license attribution.
    const alt = String(item.request?.alt || asset.alt || '').trim();
    const topic = String(item.request?.relatedTopic || '').trim();
    const shortTitle = topic.length > 28 ? topic.slice(0, 27) + '…' : topic;
    const block = asset.source === VISUAL_SOURCE.EXTERNAL
      ? embed + '\n' + externalCaptionBlock(asset, shortTitle)
      : embed;

    text = insertAfterVisualAnchor(text, block, item.request);
    if (asset.assetId) already.add(asset.assetId);
    inserted.push({
      visualId: asset.visualId,
      assetId: asset.assetId,
      path: asset.path,
      alt,
      source: asset.source || null,
      kind: asset.kind || null,
      evidenceId: asset.evidenceId || null,
      atMs: Number.isInteger(asset.atMs) ? asset.atMs : null,
      sourceEvidenceRefs: Array.isArray(item.request?.sourceEvidenceRefs) ? item.request.sourceEvidenceRefs.slice() : [],
      relatedTopic: topic,
      fallback: asset.source === VISUAL_SOURCE.VIDEO_CROP
        && asset.provenance?.fallback === 'full-frame' ? 'full-frame' : null,
    });
  }

  return { markdown: text, inserted, skipped };
}

/** Append a paragraph while keeping exactly one blank line between paragraphs. */
function appendParagraph(text, block) {
  const trimmed = String(text).replace(/\s+$/, '');
  return `${trimmed}\n\n${block}`;
}

/**
 * Represent an unresolved image request with an honest marker in the note body.
 *
 * Why write this into the body instead of only logging it: specification §§2.4 and 3.2 require
 * "when content cannot be fully identified, explicitly mark what is missing; do not fabricate it."
 * Readers must know when an expected image is missing; otherwise they may assume they overlooked it.
 */
function pendingVisualNote(unmatched = []) {
  const items = unmatched.filter((u) => u?.request);
  if (!items.length) return '';
  const lines = items.map((u) => {
    const what = String(u.request.alt || u.request.purpose || u.request.relatedTopic || '相关图示').trim();
    return `- ${what}（图片未能生成：${u.reason}）`;
  });
  return ['> **待补充图示**', ...lines].join('\n');
}

/**
 * Missing-image explanation for an asset that matched a request but could not be inserted.
 *
 * Keep this separate from pendingVisualNote because the reasons differ:
 *   pendingVisualNote means no corresponding image was found (the planner produced no asset);
 *   this case means an image was found but cannot be used (missing from disk, unsupported type, or duplicate).
 * Readers must be informed about both cases. Handling only the first creates a gap:
 * an image was generated and matched, but persistence validation failed; the body would show neither the image nor an explanation.
 * This defect was reproduced by a self-test; it is not merely a theoretical concern.
 */
function skippedVisualNote(skipped = []) {
  const items = skipped.filter((s) => s?.reason && s.reason !== '同一图片已在已有笔记中');
  if (!items.length) return '';
  const lines = items.map((s) => {
    const what = String(s.asset?.alt || '图示').trim();
    return `- ${what}（图片未插入：${s.reason}）`;
  });
  return ['> **待补充图示**', ...lines].join('\n');
}

/** Collect asset IDs already present in the body for deduplication across paragraphs. Derive them from `sha256-` filenames. */
function existingAssetIdsIn(markdown) {
  const ids = new Set();
  const re = /!\[\[([^\]]+)\]\]/g;
  let match;
  while ((match = re.exec(String(markdown || ''))) !== null) {
    const name = match[1].split('/').pop() || '';
    const stem = name.replace(/\.[^.]+$/, '');
    if (/^sha256-[0-9a-f]{8,}$/i.test(stem)) ids.add(stem);
  }
  return [...ids];
}

/**
 * Remove images from the draft that are already present in the existing note.
 *
 * Why this step is required: images can come from two sources — inserted by the application from visualRequests, or
 * **copied by the model from historical `![[...]]` references in the existing note**. The first source is deduplicated by insertImages,
 * but the second only passes the allowlist (a valid path is accepted), which can repeat the same image in multiple paragraphs.
 * A real-app sample contained 18 image references but only 11 unique images in a 5.7 KB note.
 *
 * @returns {{markdown:string, removed:Array<{assetId:string, reason:string}>}}
 */
function dropExistingEmbeds(markdown, noteBody) {
  const text = String(markdown || '');
  const existing = new Set(existingAssetIdsIn(noteBody));

  const removed = [];
  const seen = new Set();
  const lines = text.split('\n');
  const kept = [];

  for (const line of lines) {
    let next = line;
    // Replace every reference that duplicates an existing note embed; a single line may contain several.
    next = next.replace(/!\[\[([^\]]+)\]\]/g, (whole, target) => {
      const stem = (String(target).split('/').pop() || '').replace(/\.[^.]+$/, '');
      if (!/^sha256-[0-9a-f]{8,}$/i.test(stem)) return whole;
      if (existing.has(stem) || seen.has(stem)) {
        removed.push({ assetId: stem, reason: existing.has(stem) ? '同一图片已在笔记中' : '同一图片在本段重复' });
        return '';
      }
      seen.add(stem);
      return whole;
    });
    // Drop lines that contain only whitespace (including spaces left by removed references) to avoid accumulating blank lines in the note body.
    if (!next.trim()) {
      if (line.trim()) continue;
      kept.push(next);
      continue;
    }
    kept.push(next.replace(/[ \t]+$/g, ''));
  }
  return { markdown: kept.join('\n'), removed };
}

/**
 * Markdown format for external-image captions.
 *
 * Formatting choice: italicize the first line (title) and put source and license information in a blockquote.
 * Place license information in a blockquote because it describes binding obligations (such as attribution and no-derivatives requirements),
 * and must be visually distinct from an ordinary caption so readers do not mistake it for decorative text.
 */
function externalCaptionBlock(asset, caption = '') {
  const provenance = asset?.provenance || {};
  const license = asset?.license || {};
  const lines = [];

  const title = String(caption || asset?.alt || '').trim();
  if (title) lines.push(`*${title}*`);

  const sourceBits = [];
  if (provenance.pageUrl) sourceBits.push(`来源：${provenance.pageUrl}`);
  if (provenance.author) sourceBits.push(`作者：${provenance.author}`);
  if (sourceBits.length) lines.push(`> ${sourceBits.join('　')}`);

  const licenseBits = [];
  if (license.normalized) licenseBits.push(`许可：${license.normalized}`);
  else if (license.status) licenseBits.push(`许可：${license.status}`);
  else licenseBits.push('许可：未提供');
  if (license.licenseVersion) licenseBits.push(`v${license.licenseVersion}`);
  if (license.licenseUrl) licenseBits.push(license.licenseUrl);

  // When an unknown license is allowed for personal study, keep an explicit needs-verification marker:
  // if the user shares the note later, they can identify which images still require license review.
  if (!license.status || license.status === 'unknown') licenseBits.push('许可待核实');

  if (license.conditions) {
    const duties = [];
    if (license.conditions.requiresAttribution) duties.push('需署名');
    if (license.conditions.allowModify === false) duties.push('禁止演绎（不得裁剪或加标注）');
    if (license.conditions.allowCommercial === false) duties.push('仅限非商业');
    if (license.conditions.shareAlike) duties.push('衍生作品须沿用同一许可');
    if (duties.length) licenseBits.push(duties.join('、'));
  }
  lines.push(`> ${licenseBits.join('　')}`);
  return lines.join('\n');
}

/**
 * One-step operation: convert a draft's visualRequests and persisted assets into body text ready for the assembler.
 *
 * Leave the draft's other fields unchanged: pass section, evidenceRefs, and contextDelta through as-is,
 * so section continuity and evidence validation continue to use the existing logic.
 */
async function embedVisuals(draft, assets, { exists = null, existingMarkdown = '' } = {}) {
  const requests = Array.isArray(draft?.visualRequests) ? draft.visualRequests : [];
  if (!requests.length) {
    return { draft, inserted: [], skipped: [], unmatched: [], pendingNote: '' };
  }

  // Accept both sources: video crops (VIDEO_CROP) and external images (EXTERNAL).
  //
  // The previous version accepted only VIDEO_CROP because mixing sources could make provenance ambiguous. That concern was valid,
  // but the solution should not be to keep external images out of notes; that would mean an image could be found, downloaded, and persisted,
  // yet never appear in the note. The correct solution is to **generate captions according to source type**:
  // video crops include timestamp provenance; external images include source page, author, and license, so both remain traceable.
  const usable = (Array.isArray(assets) ? assets : [])
    .filter((a) => a && (a.source === VISUAL_SOURCE.VIDEO_CROP || a.source === VISUAL_SOURCE.EXTERNAL));
  const { matched, unmatched } = resolveRequests(requests, usable);

  const existingIds = existingAssetIdsIn(existingMarkdown);
  const result = await insertImages(
    { markdown: draft.markdown, matched },
    { exists, existingAssetIds: existingIds },
  );

  // Record both missing-image cases in the body; neither may be omitted:
  //   unmatched — no corresponding image was found;
  //   result.skipped — an image was found but cannot be used (missing from disk, unsupported type, or duplicate).
  // Handling only the first case leaves a gap: an image may be generated and matched, but persistence validation can fail,
  // leaving the body with neither an image nor an explanation; readers may assume no image was needed.
  const notes = [pendingVisualNote(unmatched), skippedVisualNote(result.skipped)].filter(Boolean);
  const pending = notes.join('\n\n');
  const markdown = pending ? appendParagraph(result.markdown, pending) : result.markdown;

  return {
    draft: { ...draft, markdown },
    inserted: result.inserted,
    skipped: [...result.skipped, ...unmatched.map((u) => ({ asset: null, reason: u.reason }))],
    unmatched,
    pendingNote: pending,
  };
}

module.exports = {
  IMAGE_EXTENSIONS,
  toEmbed,
  isRenderableImage,
  resolveRequests,
  insertImages,
  pendingVisualNote,
  skippedVisualNote,
  existingAssetIdsIn,
  dropExistingEmbeds,
  embedVisuals,
  externalCaptionBlock,
};
