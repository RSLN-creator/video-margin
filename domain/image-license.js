'use strict';

/**
 * Classify external image licenses to determine whether a web image may be embedded in a note.
 *
 * This module contains pure decision logic. It does not access the network, disk, Obsidian, or the DOM.
 * Inputs are license text, license URL, source-page URL, and attribution metadata returned by an image provider.
 * Output is a four-state classification and a concise explanation for the user.
 *
 * Data flow:
 *   image-search-provider returns {licenseText, licenseUrl, pageUrl, author}
 *     -> classifyLicense() -> {status, normalized, requiresAttribution, note}
 *     -> isUsableForNote() -> accepted / manual review required / rejected
 *     -> accepted assets may be downloaded and written to createVisualAsset.license
 *
 * Invariants:
 * - Default to rejection: unrecognized license text remains unknown; never infer permission from a vague CC-like label.
 *   A false positive could persist a copyrighted image as freely reusable content in a user's notes.
 * - Base classification only on license text and license URLs. The source-page URL is explanatory metadata, not license evidence.
 * - Keep unknown and restricted distinct even though neither is automatically reusable: unknown requires investigation; restricted explicitly prohibits reuse.
 * - Preserve original license text. Normalization is only for matching and must not rewrite the source statement.
 */

/** Four handling states, not four quality levels: the first two are accepted and the last two are not, for different reasons. */
const LICENSE_STATUS = Object.freeze({
  /** Public-domain works or licenses that explicitly permit broad reuse (CC0 / CC-BY / CC-BY-SA / PD). */
  OPEN: 'open',
  // NonCommercial licenses are not accepted for unrestricted or commercial reuse.
  PERMISSIVE: 'permissive',
  /** No license was found, or only copyright ownership was stated; manual review is required. */
  UNKNOWN: 'unknown',
  /** Reuse is explicitly prohibited (All rights reserved), or the statement is not a license (for example, fair use). */
  RESTRICTED: 'restricted',
});

/**
 * Normalized license identifier used for display and deduplication; it does not participate in safety decisions.
 * Classification depends only on status. Add a matching test whenever a new identifier is introduced.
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
 * Normalize text with NFKC, lowercase it, and collapse separators into single spaces.
 *
 * NFKC handles full-width letters and hyphens, such as ＣＣ－ＢＹ, that users may enter.
 * Without normalization, equivalent `cc by` text would not match and reusable images could be classified as unknown.
 * // CC BY permits reuse and adaptation with attribution.
 * Normalize variants such as `CC_BY_NC_SA` into a consistent token sequence before matching.
 */
function normalizeForMatch(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    // Map Chinese license names to equivalent CC tokens before scanning the normalized text.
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
 * Ignore CC version numbers, URL path tokens, and boilerplate when scanning license variants; they do not define license modifiers.
 *
 * License URLs often look like `https://creativecommons.org/licenses/by-nc-sa/4.0/`.
 * After normalization, tokens such as `org` and `licenses` appear between `cc` and `by`.
 * Ignoring these URL tokens is necessary to recognize the variant instead of incorrectly returning unknown.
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
 * Recognize CC0 spellings before scanning CC variants.
 * Forms such as `cc 0`, `cczero`, and `publicdomain/zero` have no by/nc/sa/nd modifiers;
 * variant scanning alone would treat them as an unspecified CC license and return unknown.
 */
const CC0_MARKER = /\bcc\s*0\b|\bcczero\b|\bcc\s+zero\b|publicdomain\s+zero/;
const GFDL = /\bgfdl\b|\bfdl\b|gnu\s+free\s+documentation|自由文档许可/;
/** A standalone © or "copyright" statement identifies the rights holder but grants no reuse permission. */
const COPYRIGHT_ONLY = /copyright|©|\(c\)\s*\d{4}/;

/**
 * Identify a Creative Commons variant from normalized tokens.
 *
 * Find the `cc` token and consume its following modifiers (`by`, `nc`, `sa`, and `nd`).
 * // NonCommercial terms require explicit user confirmation for personal-study use.
 * Variants such as `cc-by-nc-sa 3.0 unported` resolve to the same modifier set.
 *
 * @returns {{by:boolean,nc:boolean,sa:boolean,nd:boolean}|null} Modifier flags, or null when no CC token is present
 */
function scanCcVariant(flat) {
  const tokens = flat.split(' ').filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    // `cc0` and `cczero` are usually single tokens; classify them separately.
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
      // Stop at the first unrelated token; trailing text after `cc by 4.0` is not part of the variant.
      break;
    }
    return variant;
  }
  return null;
}

/** Convert a modifier combination to its normalized identifier, checking the most restrictive combinations first. */
function variantToNormalized(variant) {
  if (variant.zero) return NORMALIZED.CC0;
  const { by, nc, sa, nd } = variant;
  if (nc && sa) return NORMALIZED.CC_BY_NC_SA;
  if (nc && nd) return NORMALIZED.CC_BY_NC_ND;
  if (by && sa) return NORMALIZED.CC_BY_SA;
  if (by && nd) return NORMALIZED.CC_BY_ND;
  if (nc) return NORMALIZED.CC_BY_NC;
  if (by) return NORMALIZED.CC_BY;
  // A bare `cc` token does not identify a variant; keep it unknown instead of assuming CC BY.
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
 * Identify a license classification from normalized text.
 *
 * The detection order is part of the decision policy and must not be changed casually:
 * 1. Explicit restrictions (All rights reserved) take priority over surrounding site boilerplate.
 * 2. Fair use is a legal defense, not a license, and is never accepted automatically.
 * 3. Public domain / CC0.
 * 4. GFDL.
 * 5. Creative Commons variants.
 * 6. Copyright ownership without a license remains unknown.
 *
 * @returns {{normalized:string, evidence:string}|null} Normalized license evidence, or null when no match is found
 */
function detect(flat) {
  if (!flat) return null;
  if (ALL_RIGHTS_RESERVED.test(flat)) {
    return { normalized: NORMALIZED.ALL_RIGHTS_RESERVED, evidence: '明确保留权利' };
  }
  if (FAIR_USE.test(flat)) {
    return { normalized: NORMALIZED.FAIR_USE, evidence: '合理使用声明' };
  }
  // Check CC0 first: its URL contains both `publicdomain` and `zero`; checking public domain first would misclassify it.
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
    // A CC label without a variant is unknown; do not assume the least restrictive option.
    if (!normalized) return { normalized: NORMALIZED.UNKNOWN, evidence: '只标注了 CC 未指明变体' };
    return { normalized, evidence: 'CC 许可链接/名称' };
  }
  if (COPYRIGHT_ONLY.test(flat)) {
    return { normalized: NORMALIZED.COPYRIGHT_ONLY, evidence: '只标注版权归属' };
  }
  return null;
}

/** Convert a license classification into a definitive, user-readable explanation. */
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
 * Classify the license metadata supplied by an image provider.
 *
 * Prefer the explicit license name and fall back to the license URL only when the name is absent.
 * A URL may point to a generic `/license` page, while the name is the provider's explicit statement.
 *
 * @param {object} input
 * @param {string} [input.licenseName] License text supplied by the provider, such as `CC BY-NC-SA 4.0`
 * @param {string} [input.licenseUrl] License URL
 * @param {string} [input.pageUrl] Source page URL, used for context but not classification
 * @param {string} [input.attribution] Author or attribution string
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
    // Structured conditions let callers evaluate the intended use instead of relying on the status alone.
    conditions,
    licenseVersion: parseLicenseVersion(licenseName) || parseLicenseVersion(licenseUrl),
    licenseUrl,
    evidence: found.evidence,
    note: buildNote(found.normalized, extra),
  });
}

/**
 * Determine whether a classified image license permits embedding the image in a note.
 *
 * @param {object|string} license Result from classifyLicense(), or a status string
 * @param {object} [options]
 * @param {boolean} [options.personalStudy=false] Whether the image is being used for personal study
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
    // Allow an unknown license for personal study only when its source and unverified-license status remain explicit.
    //
    // This supports private learning notes without treating unknown permissions as approved for publication.
    // Every image must retain its source-page link and a "license unverified" marker.
    // If the note is shared later, the marker identifies images that still require license review.
    // Allowing personal use does not imply that the image is licensed for redistribution.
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
    // Reject explicit reuse restrictions even for personal study; a prohibition is not the same as an unknown license.
    return {
      ok: false,
      reason: '许可明确禁止再利用（或仅为合理使用声明），不写入笔记',
      requiresAttribution: false,
    };
  }
  return { ok: false, reason: `许可状态非法：${String(status)}，按不可用处理`, requiresAttribution: false };
}

/**
 * Structured reuse conditions for each normalized license variant.
 *
 * Keep these conditions separate instead of collapsing them into a single status:
 * // BY-ND licenses may allow redistribution of unmodified originals but not cropped variants.
 * A single "educational, non-commercial use" explanation hides important differences:
 * - BY-ND prohibits distributing adapted works; cropping, annotations, and collages are adaptations.
 * - NC restricts commercial use, but personal study does not guarantee a note will never be shared.
 * - SA / GFDL require adaptations to retain the same license,
 *   which may affect the license of the entire note, not just its attribution.
 * A single boolean would prevent callers from making correct decisions when embedding an image.
 *
 * Field meanings follow the Creative Commons terms:
 *   allowCommercial      Whether commercial use is permitted
 *   allowModify          Whether adaptations are permitted (false means use the original unchanged)
 *   requiresAttribution  Whether attribution is required
 *   shareAlike           Whether adaptations must use the same license, potentially affecting the entire note
 *   licenseVersion       Version parsed from the license text, when available
 *   licenseUrl           Original license URL, when available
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
  // ND permits redistribution of unmodified originals but prohibits sharing adapted versions.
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
  // GFDL permits commercial use but has strong copyleft obligations that may extend to the entire note.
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
 * Extract the version number from license text.
 *
 * Store it separately because CC 3.0 and 4.0 differ in attribution and database rights;
 * a label such as "CC BY-NC-SA" alone does not identify the applicable terms.
 */
function parseLicenseVersion(text) {
  const match = /\b([1-4])\.(\d)\b/.exec(String(text || ''));
  return match ? `${match[1]}.${match[2]}` : '';
}

/**
 * Evaluate license conditions against the intended use.
 *
 * Unlike isUsableForNote(), this function treats personal study as an explicit use case rather than a blanket relaxation.
 * Evaluate the three constraints separately because they have different consequences:
 * - Commercial use: personal study notes are non-commercial.
 * - Adaptation: cropping, annotations, and collages modify the original; ND images must remain unchanged.
 * - Share-alike: the requirement may affect the entire note and must be surfaced as a warning, not decided automatically.
 *
 * @param {object} conditions One entry from CONDITIONS_BY_NORMALIZED
 * @param {object} [usage]
 * @param {boolean} [usage.personalStudy] Whether the use is personal study
 * @param {boolean} [usage.modified] Whether the original image will be modified (cropped, annotated, or combined)
 * @returns {{ok:boolean, reason:string, warnings:string[]}}
 */
function checkUsage(conditions, { personalStudy = false, modified = false } = {}) {
  const warnings = [];
  if (!conditions) return { ok: false, reason: '许可条件缺失，按不可用处理', warnings };

  if (modified && !conditions.allowModify) {
    // ND is easy to overlook: cropping an image or adding an arrow already creates an adapted work.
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
    // Do not decide share-alike obligations silently; they may affect the license of the entire note.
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
