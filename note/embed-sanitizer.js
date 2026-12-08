'use strict';

/**
 * 正文里的图片引用白名单过滤。
 *
 * 这个模块是什么：把模型正文中出现的一切可能被 Obsidian 当作资源嵌入的写法，
 * 按"是否指向已校验的资产"过一遍。**不能证明是合法资产的一律移除。**
 *
 * 为什么必须单独做这一层（这是一次真实修复，不是补强）：
 *   提示词里已经写明"AI 不输出文件路径"，但模型仍然可以照写不误。
 *   实测：让正文里写 `![[../../Secret/凭据笔记]]` 与
 *   `![[Video Notes/_assets/不存在.png]]`，两条都能原样穿过
 *   `validateAssembly` 进入成品——因为那个校验只看"历史行有没有被改"，
 *   不看"新增内容里有没有越界引用"。
 *
 * 不可违反的约束：
 *   - **默认拒绝，而不是"认得的才拦"。**
 *     这是本模块最重要的一条，也是上一版做错的地方：
 *     上一版只写了两个正则（`![[...]]` 与 `![alt](url)`），
 *     于是"路径含空格"、"HTML `<img>`"、"引用式 `![x][r]`" 三种写法整类通过，
 *     加一个空格就能绕过，而且**不留任何痕迹**。
 *     正确做法是：先**移除**所有已知的嵌入形态，再对残留做检查——
 *     凡是我们无法证明合法的东西，不能留在正文里。
 *   - 只认程序产出的资产路径，不认模型的任何自我声明。
 *   - 移除后必须可解释：返回被移除的引用清单，供调用方写进"待补充图示"或日志。
 *   - 不越权读盘：本模块只比对字符串，存在性由调用方注入的谓词回答。
 *   - 不 require obsidian，不读 DOM。
 */

/** 只允许这些图片扩展名。与 note/visual-embedder 的 IMAGE_EXTENSIONS 保持一致。 */
const ALLOWED_EXT = Object.freeze(['png', 'jpg', 'jpeg', 'webp', 'gif']);

/**
 * 所有"会把本地/远程资源拉进笔记"的语法形态。
 *
 * 顺序有意义：混合形态要先于纯 wiki 处理，否则 wiki 被替换后括号里的 URL 会留下。
 * 每一类都必须能独立命中——这是"默认拒绝"能成立的前提：
 * 只要模型用了其中任何一种，就一定会被这一层看见。
 */
const EMBED_PATTERNS = [
  {
    // `![[target]](url)`：wiki 后附 URL。
    //
    // 正则要允许 `![[...]]` 与 `(...)` 之间无空格、且 `(...)` 内含 `/` 与 `:`。
    // 这个形态必须**先于**纯 wiki 处理，否则 wiki 被替换后括号里的 URL 会留下。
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
    // `![alt](url "title")`：**路径里允许空格**。
    // 上一版写 `[^)\s]+`，含一个空格就失配、不删不记——加个空格就能绕过。
    id: 'markdown-inline',
    re: /!\[[^\]\n]*\]\(\s*(<[^>\n]*>|[^)\n]*?)\s*(?:"[^"\n]*"|'[^'\n]*')?\s*\)/g,
    extract: (m, groups) => String(groups?.[1] ?? m).replace(/^<|>$/g, '').trim(),
    reason: 'Markdown 图片',
  },
  {
    // `![alt][ref]` 引用式：地址在别处的 `[ref]: url` 定义里
    id: 'markdown-reference',
    re: /!\[[^\]\n]*\]\[[^\]\n]*\]/g,
    extract: (m) => m,
    reason: '引用式图片',
  },
  {
    // HTML `<img>` / `<iframe>` / `<embed>` / `<object>` 的**配对标签整体移除**。
    // 单独移除开标签会留下 `</iframe>` 这种残渣（自测发现）。
    id: 'html-embed',
    re: /<(img|iframe|embed|object|video|audio|source)\b[^>]*>(?:[\s\S]*?<\/\1\s*>)?/gi,
    extract: (m) => {
      const src = /\b(?:src|data)\s*=\s*["']([^"']*)["']/i.exec(m);
      return src ? src[1] : m.slice(0, 60);
    },
    reason: 'HTML 嵌入标签',
  },
  {
    // `<svg onload=...>` 一类：SVG 是脚本载体，正文里不该出现
    id: 'html-svg',
    re: /<svg\b[\s\S]*?<\/svg\s*>|<svg\b[^>]*\/?>/gi,
    extract: () => '<svg>',
    reason: '内联 SVG（可携带脚本）',
  },
];

/**
 * 判断一条引用是否是"安全可保留"的。
 *
 * 四道检查，任一不过就移除：
 *   1. 形态：不能是绝对路径、不能含 `..`、不能是 URL、不能是 data:
 *   2. 位置：必须在资产目录前缀之下（由调用方给出，通常是 `Video Notes/_assets/`）
 *   3. 类型：扩展名必须是可渲染位图（SVG 一律拒，它是脚本载体）
 *   4. 存在：调用方注入的 exists() **明确**说"不在"才拒绝
 *
 * @param {string} target 引用目标
 * @param {object} ctx
 * @param {string} [ctx.assetPrefix] 允许的前缀（库内相对路径）
 * @param {(path:string)=>Promise<boolean>} [ctx.exists]
 * @returns {Promise<{ok:true, path:string} | {ok:false, reason:string}>}
 */
async function checkEmbedTarget(target, { assetPrefix = '', exists = null } = {}) {
  const raw = String(target || '').split('|')[0].trim();
  if (!raw) return { ok: false, reason: '引用为空' };

  // URL / data: 一律拒：正文里不该出现网络图片，且规范 §5.3 要求"必须是离线可访问的本地资产"
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[a-z]:\\/i.test(raw)) {
    return { ok: false, reason: `不是库内本地资源：${raw}` };
  }
  // 绝对路径（含 Windows 盘符）
  if (raw.startsWith('/') || /^[a-z]:\\/i.test(raw)) {
    return { ok: false, reason: `不接受绝对路径：${raw}` };
  }
  // 路径穿越：这是最危险的一条，能读到库内任意文件
  if (raw.split(/[\\/]/).some((seg) => seg === '..')) {
    return { ok: false, reason: `不接受路径穿越：${raw}` };
  }

  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '');
  // 前缀必须存在且必须匹配。
  //
  // 上一版写 `if (prefix && !startsWith(...))`：当调用方没给前缀时，
  // 整条检查失效，白名单退化成"库内任何存在的 png 都能嵌"。
  // 现在没有前缀等于"无法证明在资产目录内"，按拒绝处理。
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
    // 只有**明确否定**才算不存在。
    //
    // 为什么不用 `!present` 或 `catch(() => false)`：
    // 那样 `exists` 返回 undefined（谓词实现不严谨）或抛错时都会被判成"不存在"，
    // 于是**合法图片被误杀**——自测里合法 sha256 资产在 exists 返回 undefined 时
    // 被移除，理由是"资产不存在"，而实际是谓词没给答案。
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
 * 正文里是否存在**任何一种**嵌入语法。
 *
 * 为什么必须有这一条（这是一次真实修复）：调用方曾经用 `markdown.includes('![')`
 * 决定要不要过滤，而本模块同时负责清理 HTML `<img>`/`<iframe>`。
 * 于是"只含 HTML 图片、不含 Markdown 图片"的草稿会被整段跳过过滤——
 * 过滤器写了规则却永远不执行，等于没有这道闸门。
 *
 * 判据由 EMBED_PATTERNS 统一推导，不另写一份正则：
 * 两处各写一份必然漂移，而漂移的后果是"新加的形态不触发过滤"。
 *
 * @param {string} markdown
 * @returns {boolean}
 */
function hasEmbedSyntax(markdown) {
  const text = String(markdown || '');
  if (!text) return false;
  return EMBED_PATTERNS.some((pattern) => {
    // 带 g 的正则 `.test()` 会把 lastIndex 留在命中位置之后，
    // 而 `String.prototype.matchAll` 从 lastIndex 开始扫描。
    // 不还原 lastIndex 的后果不是"多过滤一次"，而是 sanitizeEmbeds 从第二个命中处
    // 开始扫，**漏掉正文里的第一个嵌入**——这是自测实测到的静默漏拦。
    const before = pattern.re.lastIndex;
    pattern.re.lastIndex = 0;
    const hit = pattern.re.test(text);
    pattern.re.lastIndex = before;
    return hit;
  });
}

/**
 * 兜底剥离：不做任何合法性判定，把所有嵌入形态直接删掉，保留其余正文。
 *
 * 用途只有一个——**过滤器自身故障时**的执行路径。
 * 取舍写在这里：安全层故障时，fail-open（原样放行）等于把未经校验的
 * `![[../../任意文件]]` 直接写进用户笔记；fail-closed（整段丢弃）会让
 * 课堂知识不可逆地消失。两者都不可接受，所以退到"宁可少一张图，
 * 也必须留下正文"这一档：删掉全部嵌入语法，正文照常提交，并留下明确日志。
 *
 * 与 sanitizeEmbeds 的区别：这里**没有**白名单，因此不做 exists 校验、
 * 不保留任何引用——包括合法资产引用。故障路径上无法区分合法与非法，
 * 少一张图是可补的，越权引用是不可逆的。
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
  // 引用式定义行同样是"地址存放处"，故障路径上不能留下
  const defRe = /^[ \t]*\[[^\]]+\]:[ \t]*(\S+)[ \t]*$/gm;
  for (const match of [...text.matchAll(defRe)]) {
    removed.push({ target: String(match[1] || '').slice(0, 120), reason: '过滤器故障兜底移除：引用式定义行' });
    text = text.replace(match[0], '');
  }
  text = text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');
  return { markdown: text, removed };
}

/**
 * 清洗正文里的图片引用。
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

  // 逐个形态处理。顺序即优先级：混合形态必须先于纯 wiki（见上面注释）。
  for (const pattern of EMBED_PATTERNS) {
    const matches = [...text.matchAll(pattern.re)];
    for (const match of matches) {
      const raw = pattern.extract(match[0], match);
      // 引用式与 HTML 标记无法直接从中取出可靠路径，一律按"无法证明合法"移除
      if (pattern.id === 'markdown-reference' || pattern.id === 'html-svg') {
        removed.push({ target: String(raw).slice(0, 120), reason: pattern.reason });
        text = text.replace(match[0], '');
        continue;
      }
      const verdict = await checkEmbedTarget(raw, { assetPrefix, exists });
      if (verdict.ok) {
        kept.push(verdict.path);
        // 关键：混合形态即使 wiki 部分合法，也**必须把附带的 URL 去掉**。
        // 否则 `![[合法图]](https://evil.com)` 会原样留着——图合法不代表外链合法。
        // 上一版在这里直接 continue，导致这条绕过（第二轮盲评指出）。
        if (pattern.id === 'wiki-with-url') {
          text = text.replace(match[0], `![[${verdict.path}]]`);
        }
        continue;
      }
      removed.push({ target: String(raw).trim().slice(0, 120), reason: verdict.reason });
      text = text.replace(match[0], '');
    }
  }

  // 清掉因移除产生的多余空行（连续 3 个以上换行压成 2 个）
  text = text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');

  // 最后一道：**引用式定义行**与任何残留的资源地址行。
  //
  // 为什么单独扫一遍：`![x][r]` 被移除后，`[r]: ../../Secret/x.png` 这行定义还在，
  // 于是越界路径仍然留在正文里（自测发现）。这类定义行本身不是嵌入语法，
  // 但它是"地址的存放处"，必须一起清掉。
  // 判据：以 `[xxx]:` 开头且值不是 http(s) 的行，一律删。
  const defRe = /^[ \t]*\[[^\]]+\]:[ \t]*(\S+)[ \t]*$/gm;
  for (const match of [...text.matchAll(defRe)]) {
    const value = String(match[1] || '').trim();
    if (/^https?:\/\//i.test(value)) {
      // 外链定义同样不该留在学习笔记正文里：正文图片必须是本地资产
      removed.push({ target: value.slice(0, 120), reason: '引用式图片定义（外部地址）' });
      text = text.replace(match[0], '');
      continue;
    }
    removed.push({ target: value.slice(0, 120), reason: '引用式图片定义（非本地资产）' });
    text = text.replace(match[0], '');
  }

  text = text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '');

  // 移除后正文可能变成空串。空正文会被组装器直接拒绝（"草稿正文为空"），
  // 于是一段只有非法图片、没有任何文字的草稿会让整个任务失败——
  // 而这不是用户想看到的结果：他更希望知道"这段只有一张不能用的图"。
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
