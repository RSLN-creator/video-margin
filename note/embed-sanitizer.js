'use strict';

/**
 * Whitelist filtering for image references in generated note bodies.
 *
 * This module examines every syntax form in model-generated text that Obsidian could interpret as an embedded resource,
 * and checks whether each reference points to a verified asset. **Remove anything that cannot be proven safe.**
 *
 * Why this layer is necessary (this fixes a reproduced defect, not merely defense in depth):
 *   The prompt says that the AI must not output file paths, but the model may still do so.
 *   A reproduced test placed `![[../../Secret/credentials-note]]` and
 *   `![[Video Notes/_assets/nonexistent.png]]` in the body; both passed through unchanged
 *   validateAssembly and reached the final note because that check only verifies whether historical lines were modified,
 *   not whether newly generated content contains an out-of-scope reference.
 *
 * Invariants:
 *   - **Default to rejection rather than blocking only recognized forms.**
 *     This is the most important rule and corrects a flaw in the previous version:
 *     the previous version handled only two patterns (`![[...]]` and `![alt](url)`),
 *     so three entire syntax classes passed through: paths containing spaces, HTML `<img>` tags, and reference-style `![x][r]` links.
 *     A single space was enough to bypass the filter, with **no diagnostic trace**.
 *     Instead, **remove** every recognized embed form first, then inspect what remains.
 *     Anything that cannot be proven safe must not remain in the note body.
 *   - Accept only asset paths produced by the application; never trust claims made by the model.
 *   - Make removals explainable: return the removed-reference list so callers can record it in a pending-image note or diagnostics.
 *   - Do not access the filesystem directly. This module compares strings only; callers provide an injected predicate to check existence.
 *   - Do not require Obsidian or access the DOM.
 */

/** Only these image extensions are allowed. Keep this list aligned with note/visual-embedder.IMAGE_EXTENSIONS. */
const ALLOWED_EXT = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif']);

/**
 * All syntax forms that can embed a local or remote resource into a note.
 *
 * Order matters: process mixed forms before pure wiki links; otherwise replacing the wiki portion leaves the URL in parentheses.
 * Every form must be independently detectable; this is required for the default-deny policy:
 * any one of these forms used by the model must be caught by this layer.
 */
const EMBED_PATTERNS = [
  {
    // `![[target]](url)`: a URL appended to a wiki embed.
    //
    // The pattern must allow no space between `![[...]]` and `(...)`, and allow `/` and `:` inside the URL.
    // Process this form **before** pure wiki embeds; otherwise the URL in parentheses remains after the wiki portion is removed.
    id: 'wiki-with-url',
    re: /!\[\[([^\]\n]+?)\]\]\s*\((?:[^()\n]*)\)/g,
    extract: (m, groups) => groups?.[1] ?? m,
    reason: '混合引用形态：wiki 链接后附带 URL',
  },
  {
    // `![[target]]` / `![[target|alias]]`
    id: 'wiki',
    re: /!\[\[([^\]\n]+?)\]\]/g,
    extract: (m, groups) => groups?.[1] ?? m,
    reason: 'wiki 嵌入',
  },
  {
    // `![alt](url "title")`: **paths may contain spaces**.
    // The previous pattern used `[^)\s]+`, so a path with a space failed to match and was neither removed nor reported; adding a space bypassed the filter.
    id: 'markdown-inline',
    re: /!\[[^\]\n]*\]\(\s*(<[^>\n]*>|[^)\n]*?)\s*(?:"[^"\n]*"|'[^'\n]*')?\s*\)/g,
    extract: (m, groups) => String(groups?.[1] ?? m).replace(/^<|>$/g, '').trim(),
    reason: 'Markdown 图片',
  },
  {
    // `![alt][ref]` reference form: the URL is stored separately in a `[ref]: url` definition.
    id: 'markdown-reference',
    re: /!\[[^\]\n]*\]\[[^\]\n]*\]/g,
    extract: (m) => m,
    reason: '引用式图片',
  },
  {
    // Remove the **entire paired element** for HTML `<img>`, `<iframe>`, `<embed>`, and `<object>` tags.
    // Removing only the opening tag leaves fragments such as `</iframe>` (found by a self-test).
    id: 'html-embed',
    re: /<(img|iframe|embed|object|video|audio|source)\b[^>]*>(?:[\s\S]*?<\/\1\s*>)?/gi,
    extract: (m) => {
      const src = /\b(?:src|data)\s*=\s*["']([^"']*)["']/i.exec(m);
      return src ? src[1] : m.slice(0, 60);
    },
    reason: 'HTML 嵌入标签',
  },
  {
    // Forms such as `<svg onload=...>`: SVG can carry scripts and must not appear in the note body.
    id: 'html-svg',
    re: /<svg\b[\s\S]*?<\/svg\s*>|<svg\b[^>]*\/?>/gi,
    extract: () => '<svg>',
    reason: '内联 SVG（可携带脚本）',
  },
];

/**
 * Determine whether a reference is safe to keep.
 *
 * Apply four checks; remove the reference if any check fails:
 *   1. Form: must not be an absolute path, contain `..`, be a URL, or use the data: scheme.
 *   2. Location: must be beneath the asset-directory prefix supplied by the caller (usually `Video Notes/_assets/`).
 *   3. Type: the extension must be a renderable bitmap format; always reject SVG because it can carry scripts.
 *   4. Existence: reject only when the caller-provided exists() predicate **explicitly** returns false.
 *
 * @param {string} target Embed target
 * @param {object} ctx
 * @param {string} [ctx.assetPrefix] Allowed asset prefix, relative to the vault
 * @param {(path:string)=>Promise<boolean>} [ctx.exists]
 * @returns {Promise<{ok:true, path:string} | {ok:false, reason:string}>}
 */
async function checkEmbedTarget(target, { assetPrefix = '', exists = null } = {}) {
  const raw = String(target || '').split('|')[0].trim();
  if (!raw) return { ok: false, reason: '引用为空' };

  // Reject URLs and data: references. Note images must be offline-accessible local assets under rule §5.3.
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z]:\\/i.test(raw)) {
    return { ok: false, reason: `不是库内本地资源：${raw}` };
  }
  // Absolute paths, including Windows drive-letter paths.
  if (raw.startsWith('/') || /^[a-z]:\\/i.test(raw)) {
    return { ok: false, reason: `不接受绝对路径：${raw}` };
  }
  // Path traversal: this is the most dangerous case because it could expose arbitrary files in the vault.
  if (raw.split(/[\\/]/).some((seg) => seg === '..')) {
    return { ok: false, reason: `不接受路径穿越：${raw}` };
  }

  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  // The asset prefix must be present and must match.
  //
  // The previous check used `if (prefix && !startsWith(...))`; when the caller omitted the prefix,
  // the entire check was bypassed and the whitelist degraded to "any existing PNG in the vault may be embedded."
  // A missing prefix now means that the reference cannot be proven to belong to the asset directory, so it is rejected.
  const prefix = String(assetPrefix || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!prefix) return { ok: false, reason: `未配置资产目录，无法证明引用合法：${raw}` };
  if (!normalized.startsWith(`${prefix}/`)) {
    return { ok: false, reason: `不在资产目录之下：${raw}` };
  }

  const ext = (normalized.split('.').pop() || '').toLowerCase();
  if (!ALLOWED_EXT.includes(ext)) {
    return { ok: false, reason: `不是可渲染的图片类型：${raw}` };
  }

  if (typeof exists === 'function') {
    // Treat a reference as missing only when existence is **explicitly denied**.
    //
    // Why not use `!present` or `catch(() => false)`:
    // those forms classify an undefined result (an incomplete predicate) or a thrown error as "missing",
    // which can **incorrectly remove a valid image**. A self-test showed a valid SHA-256 asset being removed when exists returned undefined,
    // with the reason "asset does not exist" even though the predicate had provided no answer.
    let present;
    try {
      present = await exists(normalized);
    } catch (error) {
      present = undefined;
    }
    if (present === false) return { ok: false, reason: `资产不存在：${raw}` };
  }

  return { ok: true, path: normalized };
}

/**
 * Whether the body contains **any** supported embed syntax.
 *
 * Why this check is required (it fixes a reproduced defect): callers previously used `markdown.includes('![')`
 * to decide whether filtering was needed, even though this module also removes HTML `<img>` and `<iframe>` elements.
 * As a result, a draft containing only HTML images and no Markdown image syntax skipped filtering entirely.
 * The rules existed but were never run, making the safety gate ineffective.
 *
 * Derive the detection rule from EMBED_PATTERNS instead of maintaining a separate regular expression.
 * Maintaining the logic in two places would cause drift, allowing newly added embed forms to bypass the filter.
 *
 * @param {string} markdown
 * @returns {boolean}
 */
function hasEmbedSyntax(markdown) {
  const text = String(markdown || '');
  if (!text) return false;
  return EMBED_PATTERNS.some((pattern) => {
    // A global regular expression's `.test()` leaves lastIndex at the end of the match,
    // and `String.prototype.matchAll` begins scanning from lastIndex.
    // Without resetting lastIndex, sanitizeEmbeds does not perform an extra pass; it starts scanning from the second match,
    // and **misses the first embed in the body**—a silent bypass reproduced by a self-test.
    const before = pattern.re.lastIndex;
    pattern.re.lastIndex = 0;
    const hit = pattern.re.test(text);
    pattern.re.lastIndex = before;
    return hit;
  });
}

/**
 * Fallback stripping: remove every embed form without attempting to validate it, while preserving the rest of the body.
 *
 * This path is used only when the **sanitizer itself fails**.
 * The trade-off is explicit: fail-open (passing content through unchanged) could write an unverified
 * `![[../../arbitrary-file]]` reference into the user's note; fail-closed (discarding the entire body) would
 * irreversibly discard lesson knowledge. Neither is acceptable, so choose the middle path: "lose an image if necessary,
 * but preserve the note body." Remove all embed syntax, allow the body to commit, and record a clear diagnostic.
 *
 * Unlike sanitizeEmbeds, this fallback has **no allowlist**; it does not check existence,
 * and keeps no embed references, including valid asset references. The fallback cannot distinguish valid from invalid references,
 * but a missing image can be restored later whereas an unauthorized reference may expose private content.
 *
 * @param {string} markdown
 * @returns {{markdown:string, removed:Array<{target:string, reason:string}>}}
 */
function stripEmbeds(markdown) {
  let text = String(markdown || '');
  const removed = [];
  for (const pattern of EMBED_PATTERNS) {
    const matches = [...text.matchAll(pattern.re)];
    for (const match of matches) {
      removed.push({
        target: String(pattern.extract(match[0], match) ?? match[0]).slice(0, 120),
        reason: `过滤器故障兜底移除：${pattern.reason}`,
      });
      text = text.replace(match[0], '');
    }
    pattern.re.lastIndex = 0;
  }
  // Reference-style definition lines are address holders too, so the failure path must strip them.
  const defRe = /^[ \t]*\[[^\]]+\]:[ \t]*(\S+)[ \t]*$/gm;
  for (const match of [...text.matchAll(defRe)]) {
    removed.push({ target: String(match[1] || '').slice(0, 120), reason: '过滤器故障兜底移除：引用式定义行' });
    text = text.replace(match[0], '');
  }
  text = text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');
  return { markdown: text, removed };
}

/**
 * Sanitize image references in the note body.
 *
 * @param {string} markdown
 * @param {object} [options]
 * @param {string} [options.assetPrefix]
 * @param {(path:string)=>Promise<boolean>} [options.exists]
 * @returns {Promise<{markdown:string, removed:Array<{target:string, reason:string}>, kept:string[]}>}
 */
async function sanitizeEmbeds(markdown, { assetPrefix = '', exists = null } = {}) {
  let text = String(markdown || '');
  const removed = [];
  const kept = [];

  // Process each syntax form in order. The order is the priority: mixed forms must precede pure wiki embeds (see above).
  for (const pattern of EMBED_PATTERNS) {
    const matches = [...text.matchAll(pattern.re)];
    for (const match of matches) {
      const raw = pattern.extract(match[0], match);
      // Reference-style links and HTML elements do not expose a reliable path here; remove them because their targets cannot be proven safe.
      if (pattern.id === 'markdown-reference' || pattern.id === 'html-svg') {
        removed.push({ target: String(raw).slice(0, 120), reason: pattern.reason });
        text = text.replace(match[0], '');
        continue;
      }
      const verdict = await checkEmbedTarget(raw, { assetPrefix, exists });
      if (verdict.ok) {
        kept.push(verdict.path);
        // Important: even when the wiki portion of a mixed form is valid, **remove the attached URL**.
        // Otherwise `![[valid-image]](https://evil.com)` would remain unchanged; a valid image does not make an external URL safe.
        // The previous version continued here without removing the URL, allowing this bypass (identified in the second blind review).
        if (pattern.id === 'wiki-with-url') {
          text = text.replace(match[0], `![[${verdict.path}]]`);
        }
        continue;
      }
      removed.push({ target: String(raw).trim().slice(0, 120), reason: verdict.reason });
      text = text.replace(match[0], '');
    }
  }

  // Remove extra blank lines left by deleted embeds (collapse three or more consecutive newlines to two).
  text = text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');

  // Final pass: remove **reference definitions** and any remaining resource-address lines.
  //
  // Why scan separately: after removing `![x][r]`, the definition `[r]: ../../Secret/x.png` may remain,
  // leaving an out-of-scope path in the note body (found by a self-test). A definition line is not itself embed syntax,
  // but it stores the address and must be removed as well.
  // Rule: remove every line beginning with `[xxx]:` whose value is not an http(s) URL.
  const defRe = /^[ \t]*\[[^\]]+\]:[ \t]*(\S+)[ \t]*$/gm;
  for (const match of [...text.matchAll(defRe)]) {
    const value = String(match[1] || '').trim();
    if (/^https?:\/\//i.test(value)) {
      // External-reference definitions must not remain in learning notes either; every embedded image must be a local asset.
      removed.push({ target: value.slice(0, 120), reason: '引用式图片定义（外部地址）' });
      text = text.replace(match[0], '');
      continue;
    }
    removed.push({ target: value.slice(0, 120), reason: '引用式图片定义（非本地资产）' });
    text = text.replace(match[0], '');
  }

  text = text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');

  // Removing embeds may leave an empty body. The assembler rejects empty drafts ("draft body is empty"),
  // so a draft containing only an invalid image and no text would fail the entire job.
  // That is not the desired user experience; the user should instead be told that the segment contained only an unusable image.
  if (removed.length && !text.trim()) {
    text = '（本段内容只有无法使用的图片引用，已移除，请回看视频核对原文。）';
  }

  return { markdown: text, removed, kept };
}

module.exports = {
  ALLOWED_EXT,
  EMBED_PATTERNS,
  checkEmbedTarget,
  hasEmbedSyntax,
  stripEmbeds,
  sanitizeEmbeds,
};
