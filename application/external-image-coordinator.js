'use strict';

/**
 * 外部图片协调层：把"搜索 → 筛许可 → 下载 → 落盘 → 建资产"串成一条可失败、可解释的链路。
 *
 * 这个模块是什么：Q3 的唯一入口。它把三个能力拼在一起——
 * adapters/image-search-provider（找候选）、domain/image-license（判能不能用）、
 * adapters/image-download（拿到可信字节），最后交给 infrastructure/asset-store 落盘，
 * 并产出 contracts.createVisualAsset 认可的资产对象。
 *
 * 关键数据流：
 *   resolve({courseKey, topicKey, query, limit, signal})
 *     → searchProvider.search()                     ← 全批失败则直接返回
 *     → 逐条：classifyLicense → isUsableForNote → 尺寸下限 → 声明 MIME
 *     → downloader.download()                       ← 逐条独立失败，不拖垮整批
 *     → assetStore.saveVisual()                     ← 真实落盘才继续
 *     → createVisualAsset({source:'external', ...})
 *     → {ok, assets, rejected}
 *
 * 不可违反的约束：
 *   - **搜索成功 ≠ 图片可用**。只有走完下载和落盘的结果才算资产；
 *     任何停在 URL 阶段的候选都进 rejected，绝不当作可用结果返回。
 *   - **未落盘不得引用**。assetStore.saveVisual 抛错（含配额超限）时，
 *     该候选进 rejected，不产生资产对象——笔记里不能出现指向不存在文件的链接。
 *   - **许可不可用即淘汰**。unknown（找不到许可）一律不进笔记，需要人工确认；
 *     这是与 domain/image-license 约定好的默认拒绝，本层不许放宽。
 *   - **幂等**。visualId 由 `courseKey + topicKey + imageUrl` 稳定推导，
 *     同一候选重复解析复用同一资产，不重复下载也不产生第二份文件。
 *   - 不静默吞错：每一处失败都写进 rejected 并可经 onState 上报。
 */

const { createHash } = require('node:crypto');

const {
  VISUAL_SOURCE,
  VISUAL_KIND,
  createVisualAsset,
} = require('../contracts');
const licenseLib = require('../domain/image-license');

/**
 * 尺寸下限。
 *
 * 320×200 的依据：笔记正文宽度约 700–900 px，图片缩到正文宽度时
 * 320 px 的原图仍有约 45% 缩放余量，线稿与示意图的文字还读得出来；
 * 更小的图（缩略图、图标、avatar）放进笔记只会是一片模糊。
 * 高度 200 过滤掉横幅条与装饰性按钮图。
 */
const DEFAULT_MIN_SIZE = Object.freeze({ width: 320, height: 200 });

/** 声明为这些类型的一定不是可保存位图，早期淘汰以省一次下载。 */
const REJECTED_DECLARED_MIME = Object.freeze([
  'image/svg+xml', 'text/html', 'text/plain', 'application/json',
  'application/xhtml+xml', 'text/xml', 'application/xml',
]);
const MAX_SEARCH_QUERY_CHARS = 128;

const REJECT_CODE = Object.freeze({
  SOURCE_NOT_WHITELISTED: 'SOURCE_NOT_WHITELISTED',
  UNREADABLE_IMAGE: 'UNREADABLE_IMAGE',
  QUALITY_REJECTED: 'QUALITY_REJECTED',
  LICENSE_UNKNOWN: 'LICENSE_UNKNOWN',
  LICENSE_RESTRICTED: 'LICENSE_RESTRICTED',
  LICENSE_INVALID: 'LICENSE_INVALID',
  TOO_SMALL: 'TOO_SMALL',
  BAD_MIME_DECLARED: 'BAD_MIME_DECLARED',
  DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
  SAVE_FAILED: 'SAVE_FAILED',
  ASSET_INVALID: 'ASSET_INVALID',
  SEARCH_FAILED: 'SEARCH_FAILED',
  BAD_INPUT: 'BAD_INPUT',
});

/** visualId：来源三方确定，任何一项变化都必须是新资产，否则笔记里会指向错图。 */
function visualIdFor({ courseKey, topicKey, imageUrl }) {
  const digest = createHash('sha256')
    .update(`${courseKey}\u0000${topicKey}\u0000${imageUrl}`)
    .digest('hex');
  return `ext:${digest.slice(0, 16)}`;
}

/**
 * 从搜索结果里取一个合法的视觉类别。
 * 类别只影响笔记里的展示归类，不参与安全判定，因此非法值退回 OTHER 而不是报错。
 */
function safeKind(kind) {
  return Object.values(VISUAL_KIND).includes(kind) ? kind : VISUAL_KIND.OTHER;
}

/**
 * Search providers cap one query at 128 characters. A white-label host list can
 * exceed that by itself, so emit a small number of bounded site-scoped queries
 * instead of sending one invalid request.
 */
function whitelistSearchQueries(text, whitelist, maxChars = MAX_SEARCH_QUERY_CHARS) {
  const query = String(text || '').trim();
  const hosts = Array.isArray(whitelist) ? whitelist.filter(Boolean) : [];
  if (!hosts.length) return [query.slice(0, maxChars)];
  const suffixFor = (items) => ` (${items.map((host) => `site:${host}`).join(' OR ')})`;
  const batches = [];
  let current = [];
  for (const host of hosts) {
    if (!current.length) {
      current = [host];
      continue;
    }
    const candidate = [...current, host];
    const textRoom = maxChars - suffixFor(candidate).length - 1;
    if (textRoom < Math.min(24, query.length)) {
      batches.push(current);
      current = [host];
    } else {
      current = candidate;
    }
  }
  if (current.length) batches.push(current);
  return batches.map((items) => {
    const suffix = suffixFor(items);
    const room = Math.max(1, maxChars - suffix.length - 1);
    return `${query.slice(0, room).trim()}${suffix}`.slice(0, maxChars);
  });
}

/**
 * @param {object} deps
 * @param {object} deps.searchProvider 实现 search() 的提供方
 * @param {object} deps.downloader 实现 download() 的下载器
 * @param {object} deps.assetStore 提供 saveVisual() 的存储
 * @param {object} [deps.license] 许可判定模块（默认 domain/image-license）
 * @param {(state:object) => void} [deps.onState] 进度上报，异常不得中断解析
 * @param {object} [deps.minSize] 覆盖尺寸下限
 */
function createExternalImageCoordinator({
  searchProvider,
  // 以图搜图是**独立可选**能力：它来自 DeepSeek 联网工具的 image_search，
  // 与关键词搜图不是同一条 API。不给就不做以图搜图，关键词搜图照常工作。
  imageSearchProvider = null,
  downloader,
  assetStore,
  license = licenseLib,
  // 个人学习自用：允许许可未知的图进入笔记（仍强制带来源与待核实标记）。
  // 默认 false，必须由设置显式开启。
  personalStudy = false,
  onState = null,
  minSize = {},
  allowedHosts = [],
  probeImageSize = null,
  judge = null,
} = {}) {
  if (!searchProvider || typeof searchProvider.search !== 'function') {
    throw new Error('external-image-coordinator 需要带 search() 的 searchProvider');
  }
  if (!downloader || typeof downloader.download !== 'function') {
    throw new Error('external-image-coordinator 需要带 download() 的 downloader');
  }
  if (!assetStore || typeof assetStore.saveVisual !== 'function') {
    throw new Error('external-image-coordinator 需要带 saveVisual() 的 assetStore');
  }
  const licenseJudge = license && typeof license.classifyLicense === 'function' ? license : licenseLib;
  const minWidth = Number(minSize.width ?? DEFAULT_MIN_SIZE.width);
  const minHeight = Number(minSize.height ?? DEFAULT_MIN_SIZE.height);
  const whitelist = (Array.isArray(allowedHosts) ? allowedHosts : [])
    .map((host) => String(host || '').trim().toLowerCase())
    .filter(Boolean);
  /** visualId → {asset, rejected}：同一进程内重复解析不再下载。 */
  const resolved = new Map();

  /** 状态上报不能反噬主流程，但必须留痕（用户配置的回调可以是任意代码）。 */
  const stateErrors = [];
  function report(state) {
    if (typeof onState !== 'function') return;
    try {
      onState(state);
    } catch (error) {
      stateErrors.push(error);
      if (stateErrors.length > 20) stateErrors.shift();
    }
  }

  function reject(result, code, reason) {
    return { result, code, reason };
  }

  /**
   * 把一条搜索结果处理成资产。返回 `{ok:true, asset}` 或 `{ok:false, rejected}`。
   */
  async function resolveOne({ result, courseKey, topicKey, kind, query = '', signal }) {
    if (whitelist.length) {
      let host = '';
      try { host = new URL(result.pageUrl).hostname.toLowerCase(); } catch { host = ''; }
      const allowed = host && whitelist.some((entry) => host === entry || host.endsWith(`.${entry}`));
      if (!allowed) {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.SOURCE_NOT_WHITELISTED, `来源 ${host || '未知站点'} 不在许可白名单内`),
        };
      }
    }
    // ---- 1. 许可：unknown 与 restricted 都不可用，且原因必须可分辨 ----
    const license = licenseJudge.classifyLicense({
      licenseName: result.licenseText,
      licenseUrl: result.licenseUrl,
      pageUrl: result.pageUrl,
      attribution: result.author,
    });
    // personalStudy：用户明确这是个人学习自用的笔记，允许"许可未知"的图进入，
    // 但强制带来源与待核实标记（见 domain/image-license 的注释）。
    // 明确禁止再利用（restricted）的仍然拒绝——那不是"不知道"，是"说了不行"。
    const usable = licenseJudge.isUsableForNote(license, { personalStudy });
    if (!usable.ok) {
      const code = license.status === licenseLib.LICENSE_STATUS.RESTRICTED
        ? REJECT_CODE.LICENSE_RESTRICTED
        : REJECT_CODE.LICENSE_UNKNOWN;
      return { ok: false, rejected: reject(result, code, `${usable.reason}（${license.note}）`) };
    }

    // ---- 2. 尺寸下限：只看提供方声明的像素，未声明时不拦（无法证伪） ----
    const declaredWidth = Number(result.width) || 0;
    const declaredHeight = Number(result.height) || 0;
    if (declaredWidth > 0 && declaredHeight > 0 && (declaredWidth < minWidth || declaredHeight < minHeight)) {
      return {
        ok: false,
        rejected: reject(
          result,
          REJECT_CODE.TOO_SMALL,
          `图片尺寸 ${declaredWidth}×${declaredHeight} 低于下限 ${minWidth}×${minHeight}，放进笔记会看不清`,
        ),
      };
    }

    // ---- 3. 声明的 MIME：只用来淘汰"肯定不是位图"的候选，不作为可信证据 ----
    const declaredMime = String(result.mime || '').trim().toLowerCase();
    if (declaredMime && REJECTED_DECLARED_MIME.includes(declaredMime)) {
      return {
        ok: false,
        rejected: reject(result, REJECT_CODE.BAD_MIME_DECLARED, `提供方声明为 ${declaredMime}，不是可保存的位图`),
      };
    }

    const visualId = visualIdFor({ courseKey, topicKey, imageUrl: result.imageUrl });

    // ---- 4. 下载：真实 MIME 由下载器嗅探，这里不信任何声明 ----
    const fetched = await downloader.download({ url: result.imageUrl, signal });
    if (!fetched.ok) {
      return {
        ok: false,
        rejected: reject(result, REJECT_CODE.DOWNLOAD_FAILED, `下载失败（${fetched.code}）：${fetched.reason}`),
      };
    }

    if (typeof probeImageSize === 'function') {
      const size = probeImageSize(fetched.buffer);
      if (!size || !(size.width > 0) || !(size.height > 0)) {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.UNREADABLE_IMAGE, '下载内容不是可识别的 PNG/JPEG/WebP 图片'),
        };
      }
      if (size.width < minWidth || size.height < minHeight) {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.TOO_SMALL, `真实尺寸 ${size.width}×${size.height} 低于下限 ${minWidth}×${minHeight}`),
        };
      }
    }

    if (typeof judge === 'function') {
      let verdict;
      try {
        verdict = await judge({
          buffer: fetched.buffer,
          mime: fetched.mime,
          topic: query || topicKey,
          alt: result.title || '',
          pageUrl: result.pageUrl || '',
          signal,
        });
      } catch (error) {
        verdict = { ok: false, reason: `视觉审核异常：${error?.message || error}` };
      }
      if (!verdict || verdict.ok !== true) {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.QUALITY_REJECTED, verdict?.reason || '视觉审核未通过'),
        };
      }
    }

    // ---- 5. 落盘：失败（含配额超限）不产生资产 ----
    let saved;
    try {
      saved = await assetStore.saveVisual({
        courseKey,
        visualId,
        buffer: fetched.buffer,
        mime: fetched.mime,
      });
    } catch (error) {
      if (error?.code === 'QUOTA_EXCEEDED') {
        return {
          ok: false,
          rejected: reject(result, REJECT_CODE.SAVE_FAILED, `附件配额不足，本张图片未保存：${error.message}`),
        };
      }
      return {
        ok: false,
        rejected: reject(result, REJECT_CODE.SAVE_FAILED, `图片落盘失败：${error?.message || error}`),
      };
    }

    // ---- 6. 建资产：来源与许可是 createVisualAsset 的硬性前提 ----
    let asset;
    try {
      asset = createVisualAsset({
        visualId,
        source: VISUAL_SOURCE.EXTERNAL,
        assetId: saved.assetId,
        path: saved.path,
        sha256: saved.sha256,
        bytes: saved.bytes,
        kind: safeKind(kind),
        provenance: {
          pageUrl: result.pageUrl,
          imageUrl: result.imageUrl,
          finalUrl: fetched.finalUrl,
          provider: result.provider,
          title: result.title,
          author: result.author,
          redirects: fetched.redirects,
        },
        license: {
          status: license.status,
          normalized: license.normalized,
          requiresAttribution: license.requiresAttribution,
          note: license.note,
          licenseUrl: result.licenseUrl || '',
        },
        alt: result.title || `外部图片：${topicKey}`,
      });
    } catch (error) {
      return {
        ok: false,
        rejected: reject(result, REJECT_CODE.ASSET_INVALID, `资产对象不合法：${error?.message || error}`),
      };
    }

    return { ok: true, asset, reused: Boolean(saved.reused) };
  }

  /**
   * 解析并落盘一个主题的外部图片。
   *
   * @param {object} args
   * @param {string} args.courseKey 库内子目录（与截图同体系）
   * @param {string} args.topicKey 主题稳定键
   * @param {string} args.query 检索词
   * @param {number} [args.limit]
   * @param {string} [args.kind] 目标视觉类别
   * @param {AbortSignal} [args.signal]
   * @returns {Promise<{ok:boolean, assets:Array, rejected:Array, reason?:string, provider?:string}>}
   */
  async function resolve({ courseKey, topicKey, query, limit = 5, kind = VISUAL_KIND.OTHER, signal = null } = {}) {
    const key = String(courseKey ?? '').trim();
    const topic = String(topicKey ?? '').trim();
    const text = String(query ?? '').trim();
    if (!key || !topic) {
      return {
        ok: false,
        assets: [],
        rejected: [],
        reason: `缺少 courseKey 或 topicKey，拒绝解析（courseKey=${key || '空'}，topicKey=${topic || '空'}）`,
      };
    }
    if (!text) {
      return { ok: false, assets: [], rejected: [], reason: '检索词为空，不发搜索请求' };
    }

    const queries = whitelistSearchQueries(text, whitelist);
    report({ phase: 'searching', topicKey: topic, queries });
    const outcomes = await Promise.all(queries.map((query) =>
      searchProvider.search({ query, limit, signal }).catch((error) => ({
        ok: false,
        code: 'NETWORK',
        reason: error?.message || String(error),
      }))));
    const successful = outcomes.filter((result) => result?.ok === true);
    if (!successful.length) {
      const failures = outcomes.map((result) => `${result?.code || 'UNKNOWN'}: ${result?.reason || '提供方没有返回原因'}`);
      const reason = `搜索失败：${failures.join('；')}`;
      report({ phase: 'search-failed', topicKey: topic, reason });
      // 搜索整体失败时没有任何候选可筛，这是"没找到"而不是"筛掉了"，必须区分
      return { ok: false, assets: [], rejected: [], reason };
    }

    const seenCandidates = new Set();
    const candidates = successful.flatMap((searched) =>
      (Array.isArray(searched.results) ? searched.results : []).filter((result) => {
        const key = String(result?.imageUrl || result?.pageUrl || '');
        if (!key || seenCandidates.has(key)) return false;
        seenCandidates.add(key);
        return true;
      }));
    if (candidates.length === 0) {
      const reason = `没有搜到与「${text}」相关的图片`;
      report({ phase: 'empty', topicKey: topic, reason });
      return { ok: false, assets: [], rejected: [], reason };
    }

    report({ phase: 'filtering', topicKey: topic, total: candidates.length });
    const assets = [];
    const rejected = [];

    for (const result of candidates) {
      if (signal?.aborted) {
        rejected.push(reject(result, REJECT_CODE.BAD_INPUT, '解析已取消'));
        break;
      }

      const visualId = visualIdFor({ courseKey: key, topicKey: topic, imageUrl: result.imageUrl });
      // 幂等：同一候选已经解析成功过，直接复用，不再下载也不再落盘
      if (resolved.has(visualId)) {
        const cached = resolved.get(visualId);
        if (cached.asset) {
          assets.push(cached.asset);
          continue;
        }
        rejected.push(cached.rejected);
        continue;
      }

      const outcome = await resolveOne({ result, courseKey: key, topicKey: topic, kind, query: text, signal });
      if (outcome.ok) {
        resolved.set(visualId, { asset: outcome.asset, rejected: null });
        assets.push(outcome.asset);
        report({ phase: 'downloaded', topicKey: topic, visualId: outcome.asset.visualId });
      } else {
        resolved.set(visualId, { asset: null, rejected: outcome.rejected });
        rejected.push(outcome.rejected);
        report({ phase: 'rejected', topicKey: topic, code: outcome.rejected.code, reason: outcome.rejected.reason });
      }
    }

    if (assets.length === 0) {
      // 全部被拒时 reason 必须说清"是因为许可/尺寸/下载"，不能只说"没有可用图片"
      const summary = rejected.slice(0, 3).map((r) => r.code).join('、');
      const reason = `搜到 ${candidates.length} 条候选，全部不可用（${summary}${rejected.length > 3 ? ' 等' : ''}）；未写入笔记`;
      report({ phase: 'all-rejected', topicKey: topic, reason, rejected: rejected.length });
      return { ok: false, assets: [], rejected, reason, provider: successful[0].provider };
    }

    report({ phase: 'done', topicKey: topic, accepted: assets.length, rejected: rejected.length });
    return { ok: true, assets, rejected, provider: successful[0].provider };
  }

  /**
   * 以图搜图：用一张参考图检索等价/更清晰的外部图片。
   *
   * 为什么单独一个入口，而不是让 resolve 兼容两种入参：
   * 关键词搜图与以图搜图是**两种不同的检索方式**，返回结果的可信度也不同
   * （前者是"搜到相关图"，后者是"搜到同一张图的其它版本"）。
   * 混成一个函数会让调用方以为可以随便传，而底层 API 根本不接受关键词。
   *
   * 与 resolve 共用后续全部环节：许可判定、下载、嗅探、落盘、造资产。
   *
   * @param {object} args
   * @param {string} args.courseKey
   * @param {string} args.topicKey
   * @param {string} args.imageDataUrl 参考图（data URL）
   * @param {string} [args.topic] 文字线索，帮助模型判断要找哪类图
   * @param {number} [args.limit]
   * @param {string} [args.kind]
   * @param {AbortSignal} [args.signal]
   */
  async function resolveByImage({
    courseKey, topicKey, imageDataUrl, topicHint = '', limit = 5, kind = VISUAL_KIND.OTHER, signal = null,
  } = {}) {
    const key = String(courseKey ?? '').trim();
    const topic = String(topicKey ?? '').trim();
    if (!key || !topic) {
      return {
        ok: false,
        assets: [],
        rejected: [],
        reason: `缺少 courseKey 或 topicKey，拒绝解析（courseKey=${key || '空'}，topicKey=${topic || '空'}）`,
      };
    }
    if (!imageSearchProvider || typeof imageSearchProvider.searchByImage !== 'function') {
      return {
        ok: false,
        assets: [],
        rejected: [],
        reason: '未接入以图搜图能力（需要 DeepSeek 联网工具的图片搜索），本次不做外部补充',
      };
    }
    const dataUrl = String(imageDataUrl || '').trim();
    if (!dataUrl.startsWith('data:image/')) {
      return { ok: false, assets: [], rejected: [], reason: '以图搜图需要一张参考图（data URL）' };
    }

    report({ phase: 'searching-image', topicKey: topic });
    const searched = await imageSearchProvider.searchByImage({
      imageDataUrl: dataUrl, topic: String(topicHint ?? '').trim(), limit, signal,
    });
    if (!searched || searched.ok !== true) {
      const failure = searched || {};
      const reason = `图片搜索失败（${failure.code || 'UNKNOWN'}）：${failure.reason || '提供方没有返回原因'}`;
      report({ phase: 'search-failed', topicKey: topic, reason });
      return { ok: false, assets: [], rejected: [], reason };
    }

    const candidates = Array.isArray(searched.results) ? searched.results : [];
    if (!candidates.length) {
      return { ok: false, assets: [], rejected: [], reason: '图片搜索没有返回候选' };
    }

    // 官方明确说 image_url 可能失效，所以这里对每条候选都要实际下载校验；
    // 失败的一条不能拖累其余，全部失败才报错。
    const assets = [];
    const rejected = [];
    for (const result of candidates) {
      if (signal?.aborted) {
        rejected.push(reject(result, REJECT_CODE.BAD_INPUT, '解析已取消'));
        break;
      }
      const visualId = visualIdFor({ courseKey: key, topicKey: topic, imageUrl: result.imageUrl });
      if (resolved.has(visualId)) {
        const cached = resolved.get(visualId);
        if (cached.asset) assets.push(cached.asset);
        else rejected.push(cached.rejected);
        continue;
      }
      const outcome = await resolveOne({ result, courseKey: key, topicKey: topic, kind, query: topicHint || topic, signal });
      if (outcome.ok) {
        resolved.set(visualId, { asset: outcome.asset, rejected: null });
        assets.push(outcome.asset);
      } else {
        resolved.set(visualId, { asset: null, rejected: outcome.rejected });
        rejected.push(outcome.rejected);
      }
    }

    if (!assets.length) {
      const summary = rejected.slice(0, 3).map((r) => r.code).join('、');
      return {
        ok: false,
        assets: [],
        rejected,
        reason: `图片搜索返回 ${candidates.length} 条候选，全部不可用（${summary}${rejected.length > 3 ? ' 等' : ''}）；未写入笔记`,
        provider: searched.provider,
      };
    }
    report({ phase: 'done', topicKey: topic, accepted: assets.length, rejected: rejected.length });
    return { ok: true, assets, rejected, provider: searched.provider };
  }

  /** 诊断用：本进程内已判定过的候选数与状态回调异常。不参与业务判定。 */
  function stats() {
    let accepted = 0;
    let denied = 0;
    for (const entry of resolved.values()) {
      if (entry.asset) accepted += 1;
      else denied += 1;
    }
    return { accepted, denied, stateErrors: stateErrors.slice() };
  }

  return Object.freeze({ resolve, resolveByImage, stats, visualIdFor });
}

module.exports = {
  REJECT_CODE,
  MAX_SEARCH_QUERY_CHARS,
  whitelistSearchQueries,
  DEFAULT_MIN_SIZE,
  REJECTED_DECLARED_MIME,
  createExternalImageCoordinator,
  visualIdFor,
};
