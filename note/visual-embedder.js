'use strict';

/**
 * 图片嵌入：把模型的"视觉需求"换成真实的 `![[...]]` 引用。
 *
 * 这个模块是什么：纯字符串与纯数据层。它把 `visualRequests`（模型想表达"这里缺一张图"）
 * 与已落盘的视觉资产（程序真正存下来的文件）对起来，在正文里插入图片引用。
 *
 * 关键数据流：
 *   draft.markdown + draft.visualRequests + 已落盘资产
 *     → resolveRequests()   按证据 ID 与主题匹配到具体资产
 *     → insertImages()      在对应段落后插入引用与图注
 *     → 返回新正文（仍交给 MarkdownAssembler 走只追加通道）
 *
 * 不可违反的约束：
 *   - **路径只由程序给**。模型返回的任何字符串都不得当作文件路径（规范 §5.2）。
 *     本模块只接受形如 `sha256-xxxx` 的 assetId 或已校验的 visualId，
 *     绝不把模型给的字符串拼进 `![[...]]`。
 *   - **没落盘的资产绝不引用**。引用前必须过 `assetStore.has(path)`；
 *     查不到就把这条需求降级成"图缺失"标记，而不是留一个坏链接。
 *   - 同一图片不重复插入。判据是 assetId 已在正文出现过，不是路径字面比较。
 *   - 插入只发生在**本段新增正文内部**。不触碰任何既有行，
 *     这样 MarkdownAssembler 的"历史行必须原样按序存在"校验天然成立。
 *   - 不 require obsidian，不读 DOM，不联网。
 */

const { VISUAL_SOURCE } = require('../contracts');

/** 允许的图片扩展名与 Obsidian 能直接渲染的类型一致。 */
const IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif']);

/**
 * 把资产路径转成 Obsidian 的 embed 引用。
 *
 * 用 `![[相对路径]]` 而不是 `![](相对路径)`：
 *   前者由 Obsidian 自己解析库内路径，换库/换设备不会断；
 *   后者是标准 Markdown，路径按当前文件相对位置算，笔记挪目录就全断。
 * 这正是用户笔记里既有写法（`![[Video Notes/_assets/...]]`）。
 */
function toEmbed(path) {
  const clean = String(path || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean) return '';
  return `![[${clean}]]`;
}

/** 扩展名是否可渲染。取小写后比较，容忍 `.PNG`。 */
function isRenderableImage(path) {
  const ext = String(path || '').split('.').pop().toLowerCase();
  return IMAGE_EXTENSIONS.includes(ext);
}

/**
 * 需求与资产的匹配。
 *
 * 匹配优先级（从强到弱）：
 *   1. `sourceEvidenceRefs` 命中资产的 `evidenceId` —— 最强，说明"就是这一帧"
 *   2. `sourceInterval` 包含资产 `atMs` —— 题目时间窗，解决模型拿不到精确证据 ID
 *   3. `relatedTopic` 与资产的 topicKey 精确相同 —— 外部资产在 resolver 阶段的绑定
 *   4. `relatedTopic` 与资产的 `alt` 有共同词 —— 遗留视频裁图的弱匹配
 * 刻意不做语义相似度：那需要模型，而这里必须确定性可测。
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

    // 第 1 档：证据 ID 精确命中
    let hit = pool.find((asset) => !used.has(asset.visualId)
      && asset.evidenceId
      && refs.includes(asset.evidenceId));

    // 第 2 档：题目时间窗。没有精确证据 ID 时，按 atMs 落在区间内且离中点最近选。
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

    // 第 3 档：外部资产在 resolver 阶段绑定的 topicKey（不依赖图片标题语言）
    if (!hit && request.relatedTopic) {
      const topic = String(request.relatedTopic).trim();
      hit = pool.find((asset) => !used.has(asset.visualId)
        && asset.relatedTopic
        && asset.relatedTopic === topic);
    }

    // 第 4 档：遗留视频裁图的主题词命中（仅作弱匹配）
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
 * 在正文里插入图片。
 *
 * 插入策略：用 visualRequests.relatedTopic 在新增正文中寻找最可信的知识段落，
 * 把图片放在该段后面；只有无法找到足够可信的词面锚点时才追加到本段末尾。
 * 这是保守的词面关联，不冒充完整语义理解；相关性不足时宁可追加，也不猜错知识归属。
 *
 * @param {object} input
 * @param {string} input.markdown 本段正文
 * @param {Array<{asset:object, request:object}>} input.matched 已匹配的图片
 * @param {object} [options]
 * @param {(path:string) => Promise<boolean>} [options.exists] 资产存在性检查
 * @param {string[]} [options.existingAssetIds] 额外已知的 assetId（如来自历史正文）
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

    // Alt text stays in provenance/diagnostics. The visible note does not repeat
    // a long description of labels that the reader can already see in the image.
    // External images still require visible source and licence attribution.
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

/** 追加一个新段落，保持段落之间恰好一个空行。 */
function appendParagraph(text, block) {
  const trimmed = String(text).replace(/\s+$/, '');
  return `${trimmed}\n\n${block}`;
}

/**
 * 把"解析不到的图片需求"写成正文里的诚实标记。
 *
 * 为什么要写进正文而不是只记日志：规范 §2.4 / §3.2 都要求
 * "无法完整识别时明确标注缺失内容，不允许编造"。
 * 一张本该有却没有的图，读者必须知道——否则会以为自己看漏了。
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
 * 图片"匹配上了但没能插入"时的缺图说明。
 *
 * 与 pendingVisualNote 分开是因为原因不同：
 *   pendingVisualNote 说的是"没找到对应图片"（规划层没产出）；
 *   这里说的是"图片找到了但用不了"（不在磁盘、类型不支持、已重复）。
 * 两种都必须让读者看见——只处理前者会造成一个空洞：
 * 图片确实生成了、也匹配上了，但落盘校验失败，正文里既不显示图也不提示。
 * 这正是本模块自测跑出来的缺陷，不是设计推演。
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

/** 正文里已有的 assetId 集合，用于跨段落去重。从 `sha256-` 文件名反推。 */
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
 * 把草稿里"笔记已经有的图片"删掉。
 *
 * 为什么必须有这一步：图片有两个来源——程序按 visualRequests 插入，以及
 * **模型自己照抄历史正文里的 `![[...]]`**。前者在 insertImages 里去重，
 * 后者只过白名单校验（路径合法就放行），于是同一张图会随段落重复出现。
 * 真机样例：一篇 5.7KB 的笔记里 18 处图片引用只有 11 张唯一图片。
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
    // 逐个替换掉与笔记重复的引用；同一行可能有多个。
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
    // 只剩空白（或只剩被删引用留下的空格）的行不再保留，避免正文出现空行堆叠。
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
 * 外部图片图注的 Markdown 形态。
 *
 * 排版取舍：第一行（标题）用斜体，来源与许可用引用块。
 * 为什么把许可放进引用块——它是有约束力的义务说明（"需署名""禁止演绎"），
 * 与普通图注在视觉上必须区分开，否则读者会当成装饰性说明略过。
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

  // 许可未知（个人学习自用档放行）时必须留待核实标记：
  // 哪天用户想把笔记分享出去，一眼能看出哪些图需要先确认许可。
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
 * 一站式：把草稿的 visualRequests + 已落盘资产 变成可交给组装器的正文。
 *
 * 不动 draft 的其他字段：section / evidenceRefs / contextDelta 原样透传，
 * 这样章节连续性、证据校验全部沿用既有逻辑。
 */
async function embedVisuals(draft, assets, { exists = null, existingMarkdown = '' } = {}) {
  const requests = Array.isArray(draft?.visualRequests) ? draft.visualRequests : [];
  if (!requests.length) {
    return { draft, inserted: [], skipped: [], unmatched: [], pendingNote: '' };
  }

  // 两类来源都要收：视频裁切（VIDEO_CROP）与外部图片（EXTERNAL）。
  //
  // 上一版只收 VIDEO_CROP，理由是"混进来会让来源不可判定"。那个担心是对的，
  // 但解法不该是把外部图片挡在正文之外——它会让"搜到了、下载了、落盘了、
  // 却永远进不了笔记"。正确的解法在这里：**按来源分别生成图注**，
  // 截图带时间戳溯源，外部图带来源页/作者/许可，两者都能判定来源。
  const usable = (Array.isArray(assets) ? assets : [])
    .filter((a) => a && (a.source === VISUAL_SOURCE.VIDEO_CROP || a.source === VISUAL_SOURCE.EXTERNAL));
  const { matched, unmatched } = resolveRequests(requests, usable);

  const existingIds = existingAssetIdsIn(existingMarkdown);
  const result = await insertImages(
    { markdown: draft.markdown, matched },
    { exists, existingAssetIds: existingIds },
  );

  // 两类缺图都要写进正文，缺一不可：
  //   unmatched —— 压根没找到对应图片；
  //   result.skipped —— 找到了但用不了（不在磁盘、类型不支持、已重复）。
  // 只处理前者会留一个空洞：图生成了、也匹配上了，但落盘校验失败时，
  // 正文里既没有图也没有任何提示，读者会以为这段本来就不该有图。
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
