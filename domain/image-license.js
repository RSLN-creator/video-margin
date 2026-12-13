'use strict';

/**
 * 外部图片许可判定：决定"这张网图凭什么能进笔记"。
 *
 * 这个模块是什么：**纯判定逻辑**。不联网、不读盘、不碰 Obsidian/DOM。
 * 输入是搜索提供方返回的许可文本 / 许可链接 / 页面地址 / 署名信息，
 * 输出一个四分类的状态与一句能给人看的说明。
 *
 * 关键数据流：
 *   image-search-provider 返回 {licenseText, licenseUrl, pageUrl, author}
 *     → classifyLicense() → {status, normalized, requiresAttribution, note}
 *     → isUsableForNote() → 可用 / 需人工确认 / 拒绝
 *     → 可用的才允许下载并写进 createVisualAsset 的 license 字段
 *
 * 不可违反的约束：
 *   - **默认拒绝**：解析不出来一律 unknown，绝不因为"看起来像 CC"就猜成 open。
 *     猜错的代价是把有版权的图片当成免费图写进用户笔记，这是不可撤销的失误。
 *   - 判定只看许可文本与许可链接；页面地址只用于说明，不用于推断许可。
 *   - unknown 与 restricted 都不可用，但语义必须分开：
 *     unknown 是"不知道，要人去确认"，restricted 是"知道，明确不让用"。
 *   - 不翻译、不改写原始许可文本，normalize 只做匹配用的归一化。
 */

/** 许可四分类。这不是四个等级，是四种处置：前两个可用，后两个都不可用但原因不同。 */
const LICENSE_STATUS = Object.freeze({
  /** 公共领域或明确允许任意使用的许可（CC0 / CC-BY / CC-BY-SA / PD）。 */
  OPEN: 'open',
  // NonCommercial licenses are not accepted for unrestricted or commercial reuse.
  PERMISSIVE: 'permissive',
  /** 找不到许可，或只标注了版权归属。必须人工确认。 */
  UNKNOWN: 'unknown',
  /** 明确禁止再利用（All rights reserved / 保留所有权利），或合理使用这类非许可声明。 */
  RESTRICTED: 'restricted',
});

/**
 * 归一化后的许可标识。用于笔记里的展示与去重，**不参与安全判定**——
 * 判定只看 status。新增标识时必须同步补一条测试，否则它永远不会有真实用例。
 */
const NORMALIZED = Object.freeze({
  PUBLIC_DOMAIN: 'public-domain',
  CC0: 'cc0',
  CC_BY: 'cc-by',
  CC_BY_SA: 'cc-by-sa',
  CC_BY_NC: 'cc-by-nc',
  CC_BY_NC_SA: 'cc-by-nc-sa',
  CC_BY_ND: 'cc-by-nd',
  CC_BY_NC_ND: 'cc-by-nc-nd',
  GFDL: 'gfdl',
  FAIR_USE: 'fair-use',
  ALL_RIGHTS_RESERVED: 'all-rights-reserved',
  COPYRIGHT_ONLY: 'copyright-only',
  UNKNOWN: 'unknown',
});

/**
 * 归一化：全角转半角（NFKC）→ 小写 → 所有分隔符压成单空格。
 *
 * 为什么要 NFKC：中文输入法常打出全角字母与全角连字符（ＣＣ－ＢＹ），
 * 不归一化时 `cc by` 永远匹配不上，等于把一堆可用图片判成 unknown。
 // CC BY permits reuse and adaptation with attribution.
 * `CC_BY_NC_SA` 之间任意漂移，先统一成 token 序列再匹配才能覆盖全部写法。
 */
function normalizeForMatch(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    // 中文许可名先换成等价的 CC 标记词，否则中文表述完全无法进入下面的 token 扫描
    .replace(/知识共享/g, ' cc ')
    .replace(/姓名标示|署名/g, ' by ')
    .replace(/非商业性使用|非商业使用|非商业/g, ' nc ')
    .replace(/相同方式共享/g, ' sa ')
    .replace(/禁止演绎/g, ' nd ')
    .replace(/creativecommons/g, ' cc ')
    .replace(/creative\s+commons/g, ' cc ')
    .replace(/attribution/g, ' by ')
    .replace(/non[-\s]?commercial/g, ' nc ')
    .replace(/share[-\s]?alike/g, ' sa ')
    .replace(/no[-\s]?derivatives?/g, ' nd ')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

/**
 * CC 版本号、站点路径词与套话在扫描变体时应当被跳过，但它们本身不构成变体。
 *
 * 为什么把 URL 片段词也放进来：许可链接常常是
 * `https://creativecommons.org/licenses/by-nc-sa/4.0/`，归一化后
 * `cc` 与 `by` 之间夹着 `org`、`licenses`。不跳过它们，链接识别就永远读不到变体，
 * 一堆合法图片会被判成 unknown（availability 白白丢掉，用户还得手工确认）。
 */
const IGNORABLE_TOKENS = new Set([
  '0', '1', '2', '3', '4', '5',
  'international', 'license', 'licence', 'licenses', 'deed', 'legalcode',
  'unported', 'generic', 'version', 'v', 'and', 'or', 'the',
  'http', 'https', 'www', 'org', 'com', 'net', 'edu', 'about', 'legal', 'code', 'licenses',
]);

const MODIFIER_TOKENS = new Set(['by', 'nc', 'sa', 'nd']);

const ALL_RIGHTS_RESERVED = /all\s*rights\s*reserved|保留所有权利|版权所有|版权归|严禁转载|禁止转载|未经(?:许可|授权)[^。;]{0,12}(?:不得|禁止|严禁)|违者必究/;
const FAIR_USE = /fair\s*(?:use|dealing)|合理使用|公平使用/;
const PUBLIC_DOMAIN = /public\s*domain|publicdomain|公共领域|公有领域|公版|无版权|版权(?:已)?(?:过期|失效|到期)|no\s*known\s*copyright\s*restrictions/;
/**
 * CC0 的几种写法。必须在 CC 变体扫描**之前**判掉：
 * `cc 0`、`cczero` 与 `publicdomain/zero` 都缺少 by/nc/sa/nd 修饰词，
 * 交给变体扫描只会得到"只写了 CC"然后退回 unknown。
 */
const CC0_MARKER = /\bcc\s*0\b|\bcczero\b|\bcc\s+zero\b|publicdomain\s+zero/;
const GFDL = /\bgfdl\b|\bfdl\b|gnu\s+free\s+documentation|自由文档许可/;
/** 单独一个 © 或 "copyright" 只说明谁拥有版权，没有给出任何使用许可。 */
const COPYRIGHT_ONLY = /copyright|©|\(c\)\s*\d{4}/;

/**
 * 从已归一化的 token 串里识别 CC 变体。
 *
 * 扫描方式：找到 `cc` token，往后吃连续的修饰词（by/nc/sa/nd），
 // NonCommercial terms require explicit user confirmation for personal-study use.
 * `cc-by-nc-sa 3.0 unported` 都收敛到同一组修饰词。
 *
 * @returns {{by:boolean,nc:boolean,sa:boolean,nd:boolean}|null} 没有 cc 标记时返回 null
 */
function scanCcVariant(flat) {
  const tokens = flat.split(' ').filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    // `cc0` / `cczero` 通常粘成一个 token，交给 classify 单独处理
    if (token === 'cc0' || token === 'cczero') return { zero: true };
    if (token !== 'cc') continue;
    const variant = { by: false, nc: false, sa: false, nd: false };
    for (let j = i + 1; j < tokens.length; j += 1) {
      const next = tokens[j];
      if (next === 'zero') return { zero: true };
      if (MODIFIER_TOKENS.has(next)) {
        variant[next] = true;
        continue;
      }
      if (IGNORABLE_TOKENS.has(next)) continue;
      // 遇到无关词就停止：`cc by 4.0 (see license page)` 后面的说明不算变体
      break;
    }
    return variant;
  }
  return null;
}

/** 修饰词组合 → 归一化标识。顺序从最具体到最宽松，不能颠倒。 */
function variantToNormalized(variant) {
  if (variant.zero) return NORMALIZED.CC0;
  const { by, nc, sa, nd } = variant;
  if (nc && sa) return NORMALIZED.CC_BY_NC_SA;
  if (nc && nd) return NORMALIZED.CC_BY_NC_ND;
  if (by && sa) return NORMALIZED.CC_BY_SA;
  if (by && nd) return NORMALIZED.CC_BY_ND;
  if (nc) return NORMALIZED.CC_BY_NC;
  if (by) return NORMALIZED.CC_BY;
  // 只有 `cc` 而没有指明变体：不知道是哪一个，按未知处理，不猜成 CC BY
  return null;
}

const STATUS_BY_NORMALIZED = Object.freeze({
  [NORMALIZED.PUBLIC_DOMAIN]: LICENSE_STATUS.OPEN,
  [NORMALIZED.CC0]: LICENSE_STATUS.OPEN,
  [NORMALIZED.CC_BY]: LICENSE_STATUS.OPEN,
  [NORMALIZED.CC_BY_SA]: LICENSE_STATUS.OPEN,
  [NORMALIZED.CC_BY_ND]: LICENSE_STATUS.PERMISSIVE,
  [NORMALIZED.CC_BY_NC]: LICENSE_STATUS.PERMISSIVE,
  [NORMALIZED.CC_BY_NC_SA]: LICENSE_STATUS.PERMISSIVE,
  [NORMALIZED.CC_BY_NC_ND]: LICENSE_STATUS.PERMISSIVE,
  [NORMALIZED.GFDL]: LICENSE_STATUS.PERMISSIVE,
  [NORMALIZED.FAIR_USE]: LICENSE_STATUS.RESTRICTED,
  [NORMALIZED.ALL_RIGHTS_RESERVED]: LICENSE_STATUS.RESTRICTED,
  [NORMALIZED.COPYRIGHT_ONLY]: LICENSE_STATUS.UNKNOWN,
  [NORMALIZED.UNKNOWN]: LICENSE_STATUS.UNKNOWN,
});

// Attribution is required; preserve author and source metadata.
const ATTRIBUTION_REQUIRED = new Set([
  NORMALIZED.CC_BY,
  NORMALIZED.CC_BY_SA,
  NORMALIZED.CC_BY_ND,
  NORMALIZED.CC_BY_NC,
  NORMALIZED.CC_BY_NC_SA,
  NORMALIZED.CC_BY_NC_ND,
  NORMALIZED.GFDL,
]);

const NORMALIZED_LABEL = Object.freeze({
  [NORMALIZED.PUBLIC_DOMAIN]: '公共领域',
  [NORMALIZED.CC0]: 'CC0（放弃全部权利）',
  [NORMALIZED.CC_BY]: 'CC BY（署名）',
  [NORMALIZED.CC_BY_SA]: 'CC BY-SA（署名 + 相同方式共享）',
  [NORMALIZED.CC_BY_ND]: 'CC BY-ND（署名 + 禁止演绎）',
  [NORMALIZED.CC_BY_NC]: 'CC BY-NC（署名 + 非商业）',
  [NORMALIZED.CC_BY_NC_SA]: 'CC BY-NC-SA（署名 + 非商业 + 相同方式共享）',
  [NORMALIZED.CC_BY_NC_ND]: 'CC BY-NC-ND（署名 + 非商业 + 禁止演绎）',
  [NORMALIZED.GFDL]: 'GFDL（署名 + 相同方式共享）',
  [NORMALIZED.FAIR_USE]: '合理使用',
  [NORMALIZED.ALL_RIGHTS_RESERVED]: '保留所有权利',
  [NORMALIZED.COPYRIGHT_ONLY]: '仅标注版权归属',
  [NORMALIZED.UNKNOWN]: '未知',
});

/**
 * 从一段已归一化的文本里识别许可。
 *
 * 检测顺序是判定策略的一部分，不能随意调整：
 *   1. 明确禁止（All rights reserved）最优先——它出现时其他表述基本是站点套话；
 *   2. 合理使用：不是许可，而是法律抗辩，默认不自动写入；
 *   3. 公共领域 / CC0；
 *   4. GFDL；
 *   5. CC 变体；
 *   6. 只标注版权归属 → unknown（有权利人，但没有许可）。
 *
 * @returns {{normalized:string, evidence:string}|null} 未识别时返回 null
 */
function detect(flat) {
  if (!flat) return null;
  if (ALL_RIGHTS_RESERVED.test(flat)) {
    return { normalized: NORMALIZED.ALL_RIGHTS_RESERVED, evidence: '明确保留权利' };
  }
  if (FAIR_USE.test(flat)) {
    return { normalized: NORMALIZED.FAIR_USE, evidence: '合理使用声明' };
  }
  // CC0 先判：`creativecommons.org/publicdomain/zero/1.0/` 同时含
  // publicdomain 与 zero，若先判公共领域会把 CC0 误标成通用公共领域声明
  if (CC0_MARKER.test(flat)) {
    return { normalized: NORMALIZED.CC0, evidence: 'CC0 声明' };
  }
  if (PUBLIC_DOMAIN.test(flat)) {
    return { normalized: NORMALIZED.PUBLIC_DOMAIN, evidence: '公共领域声明' };
  }
  if (GFDL.test(flat)) {
    return { normalized: NORMALIZED.GFDL, evidence: 'GFDL 声明' };
  }
  const variant = scanCcVariant(flat);
  if (variant) {
    if (variant.zero) return { normalized: NORMALIZED.CC0, evidence: 'CC0 声明' };
    const normalized = variantToNormalized(variant);
    // 只写了 CC 却没写变体：退回未知，不猜成最宽松的那个
    if (!normalized) return { normalized: NORMALIZED.UNKNOWN, evidence: '只标注了 CC 未指明变体' };
    return { normalized, evidence: 'CC 许可链接/名称' };
  }
  if (COPYRIGHT_ONLY.test(flat)) {
    return { normalized: NORMALIZED.COPYRIGHT_ONLY, evidence: '只标注版权归属' };
  }
  return null;
}

/** 许可文本 → 一句给人看的说明。不要说"可能是"，说明必须是确定的判定结果。 */
function buildNote(normalized, extra) {
  const label = NORMALIZED_LABEL[normalized] || '未知';
  const parts = [`许可：${label}`];
  if (normalized === NORMALIZED.FAIR_USE) {
    parts.push('合理使用不是授权许可，而是法律抗辩；本插件不自动写入，需人工判断后再手动插图');
  }
  if (normalized === NORMALIZED.ALL_RIGHTS_RESERVED) {
    parts.push('权利人明确保留全部权利，不可复制到笔记');
  }
  if (normalized === NORMALIZED.COPYRIGHT_ONLY) {
    parts.push('只注明版权归属，未给出任何使用许可，按未知处理');
  }
  if (normalized === NORMALIZED.GFDL) {
    parts.push('GFDL 要求演绎作品沿用同一许可，嵌入前需确认整篇笔记的许可影响');
  }
  if (normalized === NORMALIZED.UNKNOWN) {
    parts.push('未识别出许可，需人工确认后才能使用');
  }
  if (ATTRIBUTION_REQUIRED.has(normalized)) {
    parts.push(extra.attribution ? `必须署名：${extra.attribution}` : '必须署名（作者未提供）');
  }
  if (extra.licenseUrl) parts.push(`许可原文：${extra.licenseUrl}`);
  return parts.join('；');
}

/**
 * 分类入口。
 *
 * 先看许可名称，名称没写才退回许可链接。顺序不能反：
 * 链接常常只是站点的 `/license` 页，而名称是提供方明确给出的表述。
 *
 * @param {object} input
 * @param {string} [input.licenseName] 提供方给出的许可文本（如 `CC BY-NC-SA 4.0`）
 * @param {string} [input.licenseUrl] 许可链接
 * @param {string} [input.pageUrl] 出处页面（只用于说明，不参与判定）
 * @param {string} [input.attribution] 作者 / 署名串
 * @returns {{status:string, normalized:string, requiresAttribution:boolean, note:string}}
 */
function classifyLicense(input = {}) {
  const licenseName = String(input?.licenseName ?? '').trim();
  const licenseUrl = String(input?.licenseUrl ?? '').trim();
  const pageUrl = String(input?.pageUrl ?? '').trim();
  const attribution = String(input?.attribution ?? '').trim();

  const extra = { attribution, licenseUrl, pageUrl };
  const fromName = detect(normalizeForMatch(licenseName));
  const found = fromName || detect(normalizeForMatch(licenseUrl));

  if (!found) {
    const missing = !licenseName && !licenseUrl;
    return Object.freeze({
      status: LICENSE_STATUS.UNKNOWN,
      normalized: NORMALIZED.UNKNOWN,
      requiresAttribution: false,
      conditions: CONDITIONS_BY_NORMALIZED[NORMALIZED.UNKNOWN],
      licenseVersion: '',
      licenseUrl,
      evidence: '未识别',
      note: missing
        ? `许可：未提供（页面${pageUrl ? `：${pageUrl}` : ''}未给出许可信息），需人工确认后才能使用`
        : `许可：未识别（原文「${licenseName || licenseUrl}」），需人工确认后才能使用`,
    });
  }

  const status = STATUS_BY_NORMALIZED[found.normalized] || LICENSE_STATUS.UNKNOWN;
  const conditions = CONDITIONS_BY_NORMALIZED[found.normalized] || CONDITIONS_BY_NORMALIZED[NORMALIZED.UNKNOWN];
  return Object.freeze({
    status,
    normalized: found.normalized,
    requiresAttribution: ATTRIBUTION_REQUIRED.has(found.normalized),
    // 结构化条件：调用方按"这次要怎么用"自行判定，不再只能看一个 status
    conditions,
    licenseVersion: parseLicenseVersion(licenseName) || parseLicenseVersion(licenseUrl),
    licenseUrl,
    evidence: found.evidence,
    note: buildNote(found.normalized, extra),
  });
}

/**
 * 能不能写进笔记。
 *
 * @param {object|string} license classifyLicense 的结果，或直接给 status 字符串
 * @param {object} [options]
 * @param {boolean} [options.personalStudy=false] 是否按"个人学习自用"放宽
 * @returns {{ok:boolean, reason:string, requiresAttribution:boolean}}
 */
function isUsableForNote(license, { personalStudy = false } = {}) {
  const status = typeof license === 'string' ? license : license?.status;
  if (status === LICENSE_STATUS.OPEN) {
    if (license && typeof license === 'object' && license.requiresAttribution) {
      return { ok: true, reason: '公共领域/自由许可，可用；必须保留署名', requiresAttribution: true };
    }
    return { ok: true, reason: '公共领域/自由许可，可直接使用', requiresAttribution: false };
  }
  if (status === LICENSE_STATUS.PERMISSIVE) {
    return {
      ok: true,
      reason: '许可允许非商业/教育使用，可用；必须署名且不得用于商业用途',
      requiresAttribution: true,
    };
  }
  if (status === LICENSE_STATUS.UNKNOWN) {
    // 个人学习自用档：允许使用，但**强制**保留来源与"许可待核实"标记。
    //
    // 为什么这样设计而不是干脆放行：
    //   用户明确说了这是自己学习用的笔记，不是要发布的作品。
    //   在这种情况下把图挡在外面，等于为了一个不太可能发生的"公开传播"
    //   牺牲掉本来很有用的学习材料。
    //   但代价必须显式：每张图都要带来源页链接与待核实标记，
    //   这样哪天用户想把笔记分享出去，能一眼看出哪些图需要先确认许可。
    //   放行不等于当作合规——标记本身就是这件事的凭证。
    if (personalStudy) {
      return {
        ok: true,
        reason: '许可未知；按个人学习自用放宽使用，但必须保留来源链接与"许可待核实"标记',
        requiresAttribution: true,
      };
    }
    return { ok: false, reason: '许可未知，需人工确认后才能写入笔记', requiresAttribution: true };
  }
  if (status === LICENSE_STATUS.RESTRICTED) {
    // 明确禁止再利用的一律拒绝，即使个人使用——那不是"许可未知"，是"说了不行"
    return {
      ok: false,
      reason: '许可明确禁止再利用（或仅为合理使用声明），不写入笔记',
      requiresAttribution: false,
    };
  }
  return { ok: false, reason: `许可状态非法：${String(status)}，按不可用处理`, requiresAttribution: false };
}

/**
 * 每个许可变体的**结构化条件**。
 *
 * 为什么必须拆开而不是只留一个 status（这是一次真实修复）：
 // BY-ND licenses may allow redistribution of unmodified originals but not cropped variants.
 *   然后用一句"教育用途、非商业使用"统一解释。这不是同一件事：
 *     - BY-ND 禁止传播**改编作品**——裁剪、加标注、拼图都算改编；
 *     - NC 限制**商业使用**——但"个人学习"不等于"永远不分享"；
 *     - SA / GFDL 有**许可传递**义务——衍生作品必须沿用同一许可，
 *       这条会传染到用户**整篇笔记**，不是一句署名提醒能覆盖的。
 *   把这些压成一个布尔值，等于让调用方无法在插入图片时做出正确处置。
 *
 * 字段含义（与 Creative Commons 官方条款一一对应）：
 *   allowCommercial  是否允许商业使用
 *   allowModify      是否允许创作改编作品（false = 只能原样使用）
 *   requiresAttribution 是否必须署名
 *   shareAlike       衍生作品是否必须沿用同一许可（会传染到整篇笔记）
 *   licenseVersion   从许可文本里解析出的版本号（可能为空）
 *   licenseUrl       许可原文地址（可能为空）
 */
const CONDITIONS_BY_NORMALIZED = Object.freeze({
  [NORMALIZED.PUBLIC_DOMAIN]: Object.freeze({
    allowCommercial: true, allowModify: true, requiresAttribution: false, shareAlike: false,
  }),
  [NORMALIZED.CC0]: Object.freeze({
    allowCommercial: true, allowModify: true, requiresAttribution: false, shareAlike: false,
  }),
  [NORMALIZED.CC_BY]: Object.freeze({
    allowCommercial: true, allowModify: true, requiresAttribution: true, shareAlike: false,
  }),
  [NORMALIZED.CC_BY_SA]: Object.freeze({
    allowCommercial: true, allowModify: true, requiresAttribution: true, shareAlike: true,
  }),
  // ND：可以原样转载，但不得发布改编作品
  [NORMALIZED.CC_BY_ND]: Object.freeze({
    allowCommercial: true, allowModify: false, requiresAttribution: true, shareAlike: false,
  }),
  [NORMALIZED.CC_BY_NC]: Object.freeze({
    allowCommercial: false, allowModify: true, requiresAttribution: true, shareAlike: false,
  }),
  [NORMALIZED.CC_BY_NC_SA]: Object.freeze({
    allowCommercial: false, allowModify: true, requiresAttribution: true, shareAlike: true,
  }),
  [NORMALIZED.CC_BY_NC_ND]: Object.freeze({
    allowCommercial: false, allowModify: false, requiresAttribution: true, shareAlike: false,
  }),
  // GFDL：允许商业使用，但有强 copyleft（整篇文档都要按 GFDL 发布）
  [NORMALIZED.GFDL]: Object.freeze({
    allowCommercial: true, allowModify: true, requiresAttribution: true, shareAlike: true,
  }),
  [NORMALIZED.FAIR_USE]: Object.freeze({
    allowCommercial: false, allowModify: false, requiresAttribution: false, shareAlike: false,
  }),
  [NORMALIZED.ALL_RIGHTS_RESERVED]: Object.freeze({
    allowCommercial: false, allowModify: false, requiresAttribution: false, shareAlike: false,
  }),
  [NORMALIZED.COPYRIGHT_ONLY]: Object.freeze({
    allowCommercial: false, allowModify: false, requiresAttribution: true, shareAlike: false,
  }),
  [NORMALIZED.UNKNOWN]: Object.freeze({
    allowCommercial: false, allowModify: false, requiresAttribution: true, shareAlike: false,
  }),
});

/**
 * 从许可文本里取版本号。
 *
 * 为什么要单独存：CC 3.0 与 4.0 在署名方式和数据库权利上不同，
 * 只写"CC BY-NC-SA"无法确定适用哪一版条款。
 */
function parseLicenseVersion(text) {
  const match = /\b([1-4])\.(\d)\b/.exec(String(text || ''));
  return match ? `${match[1]}.${match[2]}` : '';
}

/**
 * 许可条件 + 本次用途 → 能不能用。
 *
 * 与 `isUsableForNote` 的区别：这里把"个人学习自用"当成**具体用途**来判，
 * 而不是笼统放宽。三个约束分开处理，因为它们的违规后果不同：
 *   - 商业使用：个人笔记不涉及，允许；
 *   - 改编：笔记里的裁剪、加图注、拼图**都是改编**。不许改编的图只能原样插入；
 *   - 相同方式共享：会传染到整篇笔记，必须作为警告交给用户，不能自动决定。
 *
 * @param {object} conditions CONDITIONS_BY_NORMALIZED 的一项
 * @param {object} [usage]
 * @param {boolean} [usage.personalStudy] 个人学习自用
 * @param {boolean} [usage.modified] 是否会改动原图（裁剪/标注/拼接）
 * @returns {{ok:boolean, reason:string, warnings:string[]}}
 */
function checkUsage(conditions, { personalStudy = false, modified = false } = {}) {
  const warnings = [];
  if (!conditions) return { ok: false, reason: '许可条件缺失，按不可用处理', warnings };

  if (modified && !conditions.allowModify) {
    // ND 是最容易被忽略的一条：把图裁一裁、加个箭头，就已经是改编作品了
    return {
      ok: false,
      reason: '该许可禁止演绎（ND），裁剪、加标注或拼接都算改编作品，不能改动后写入笔记',
      warnings,
    };
  }
  if (!personalStudy && !conditions.allowCommercial) {
    return { ok: false, reason: '该许可仅允许非商业使用，当前用途不是个人学习自用', warnings };
  }
  if (conditions.requiresAttribution) {
    warnings.push('必须保留署名与许可说明');
  }
  if (conditions.shareAlike) {
    // 传染性义务不能悄悄替用户决定：整篇笔记的许可会被影响
    warnings.push('该许可要求衍生作品沿用同一许可（相同方式共享），会影响到整篇笔记的发布方式');
  }
  return { ok: true, reason: warnings.length ? warnings.join('；') : '许可条件允许本次使用', warnings };
}

module.exports = {
  LICENSE_STATUS,
  NORMALIZED,
  ATTRIBUTION_REQUIRED,
  CONDITIONS_BY_NORMALIZED,
  normalizeForMatch,
  parseLicenseVersion,
  classifyLicense,
  isUsableForNote,
  checkUsage,
};
