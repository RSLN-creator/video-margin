'use strict';

/**
 * Tests for the image-embed allowlist filter.
 *
 * These cases derive from a real security violation: an independent blind evaluation caused the model to emit
 * `![[../../Secret/Credentials.md]]`, which was copied unchanged into the finished note.
 * Every case here is an attack vector, not a feature scenario.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  sanitizeEmbeds, checkEmbedTarget, hasEmbedSyntax, stripEmbeds,
} = require('../note/embed-sanitizer');

const PREFIX = 'Video Notes/_assets';

/** Default existence check: only sha256-* files under the asset directory are considered present. */
const assetExists = async (p) => /^Video Notes\/_assets\/[^/]+\/sha256-[0-9a-f]{8,}\.(png|jpg|jpeg|webp|gif)$/i.test(p);

/* ---------------- Path traversal (highest risk) ---------------- */

test('路径穿越的引用必须被移除', async () => {
  const md = '正常推导。\n\n![[../../Secret/凭据笔记.md]]\n\n继续。';
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.markdown.includes('../../Secret'), false, '越界引用不得保留');
  assert.equal(result.markdown.includes('凭据笔记'), false);
  assert.equal(result.removed.length, 1);
  assert.match(result.removed[0].reason, /路径穿越/);
  assert.ok(result.markdown.includes('正常推导。'), '正文其余内容必须保留');
});

test('多级穿越与反斜杠穿越都要拦', async () => {
  for (const target of ['../a.png', '../../a.png', '..\\..\\a.png', 'a/../../b.png']) {
    const result = await sanitizeEmbeds(`![[${target}]]`, { assetPrefix: PREFIX, exists: assetExists });
    assert.equal(result.removed.length, 1, `${target} 应被移除`);
  }
});

/* ---------------- Absolute paths and URLs ---------------- */

test('绝对路径不得被接受', async () => {
  for (const target of ['/etc/passwd.png', 'C:\\Windows\\a.png', 'D:/a.png']) {
    const verdict = await checkEmbedTarget(target, { assetPrefix: PREFIX, exists: assetExists });
    assert.equal(verdict.ok, false, `${target} 应被拒绝`);
  }
});

test('网络图片与 data URL 不得写进正文', async () => {
  for (const target of ['https://evil.com/a.png', 'http://evil.com/a.png', 'data:image/png;base64,AAA']) {
    const verdict = await checkEmbedTarget(target, { assetPrefix: PREFIX, exists: assetExists });
    assert.equal(verdict.ok, false, `${target} 应被拒绝`);
    assert.match(verdict.reason, /不是库内本地资源/);
  }
});

/* ---------------- Prefixes and types ---------------- */

test('资产目录之外的库内文件不得被嵌入', async () => {
  const result = await sanitizeEmbeds('![[Private/diary.md]]', { assetPrefix: PREFIX, exists: async () => true });
  assert.equal(result.removed.length, 1);
  assert.match(result.removed[0].reason, /不在资产目录之下/);
});

test('SVG 与可执行类型一律拒绝（脚本载体）', async () => {
  for (const target of ['Video Notes/_assets/c/a.svg', 'Video Notes/_assets/c/a.html', 'Video Notes/_assets/c/a.js']) {
    const verdict = await checkEmbedTarget(target, { assetPrefix: PREFIX, exists: async () => true });
    assert.equal(verdict.ok, false, `${target} 应被拒绝`);
    assert.match(verdict.reason, /不是可渲染的图片类型/);
  }
});

/* ---------------- Existence checks ---------------- */

test('指向不存在资产的引用被移除（规范 §5.3 禁止坏链接）', async () => {
  const result = await sanitizeEmbeds(
    '![[]]\n\n![[Video Notes/_assets/c/sha256-deadbeefdeadbeef.png]]',
    { assetPrefix: PREFIX, exists: async () => false },
  );
  assert.equal(result.markdown.includes('sha256-deadbeef'), false);
  assert.ok(result.removed.some((r) => /资产不存在/.test(r.reason)));
});

test('明确判定不存在时才移除（这是唯一的存在性拦截条件）', async () => {
  const result = await sanitizeEmbeds(
    '![[Video Notes/_assets/c/sha256-aabbccddeeff0011.png]]',
    { assetPrefix: PREFIX, exists: async () => false },
  );
  assert.equal(result.removed.length, 1);
  assert.match(result.removed[0].reason, /资产不存在/);
});

test('谓词只"无法给答案"时不得误杀合法图', async () => {
  // A self-test exposed a false positive: when exists returns undefined due to an incomplete implementation,
  // a valid sha256 asset was removed with the reason "asset missing". That is an incorrect rejection.
  // Only an explicit false now means that the asset does not exist.
  const good = 'Video Notes/_assets/c/sha256-0123456789abcdef.png';
  for (const [label, fn] of [
    ['undefined', async () => undefined],
    ['null', async () => null],
    ['"yes"', async () => 'yes'],
    ['throw', async () => { throw new Error('boom'); }],
  ]) {
    const result = await sanitizeEmbeds(`![[${good}]]`, { assetPrefix: PREFIX, exists: fn });
    assert.equal(result.removed.length, 0, `exists ${label} 时不该误杀合法图`);
    assert.ok(result.markdown.includes(good));
  }
});

/* ---------------- Valid references must be accepted ---------------- */

test('资产目录下真实存在的位图必须保留', async () => {
  const good = 'Video Notes/_assets/BV1xx/sha256-0123456789abcdef.png';
  const md = `电路如下：\n\n![[${good}]]\n\n继续推导。`;
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.removed.length, 0, '合法引用不该被误杀');
  assert.equal(result.markdown.includes(good), true);
  assert.deepEqual(result.kept, [good]);
});

test('带别名的 wiki 引用能正确取到路径', async () => {
  const good = 'Video Notes/_assets/BV1xx/sha256-0123456789abcdef.png';
  const result = await sanitizeEmbeds(`![[${good}|800]]`, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.removed.length, 0);
  assert.deepEqual(result.kept, [good]);
});

test('标准 Markdown 图片形态也过同样检查', async () => {
  const okResult = await sanitizeEmbeds('![电路](Video Notes/_assets/c/sha256-aabbccddeeff0011.png)', {
    assetPrefix: PREFIX, exists: assetExists,
  });
  assert.equal(okResult.removed.length, 0);
  const badResult = await sanitizeEmbeds('![x](../../secret.png)', { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(badResult.removed.length, 1);
  assert.equal(badResult.markdown.includes('secret'), false);
});

/* ---------------- Mixed cases and boundaries ---------------- */

test('混合正文：只移除非法引用，其余一字不动', async () => {
  const good = 'Video Notes/_assets/BV1xx/sha256-0123456789abcdef.png';
  const md = [
    '由虚短可得两输入端电位相等。',
    '',
    `![[${good}]]`,
    '',
    '![[../../Secret/x.png]]',
    '',
    '![[https://evil.com/y.png]]',
    '',
    '整理后得到结果。',
  ].join('\n');
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.removed.length, 2);
  assert.equal(result.kept.length, 1);
  assert.ok(result.markdown.includes('由虚短可得'));
  assert.ok(result.markdown.includes('整理后得到结果。'));
  assert.equal(result.markdown.includes('Secret'), false);
  assert.equal(result.markdown.includes('evil.com'), false);
});

test('没有图片的正文原样返回', async () => {
  const md = '纯文字段落，公式 $E=mc^2$，没有图片。';
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.markdown, md);
  assert.equal(result.removed.length, 0);
});

test('空输入不抛错', async () => {
  for (const input of ['', null, undefined]) {
    const result = await sanitizeEmbeds(input, { assetPrefix: PREFIX });
    assert.equal(result.markdown, '');
  }
});

test('不传 assetPrefix 时一律拒绝（不再有宽松档）', async () => {
  // The previous behavior was inverted: when no prefix was supplied, it performed only a shape check,
  // which reduced the allowlist to "any existing PNG anywhere in the vault may be embedded".
  // No prefix now means the path cannot be proven to belong to the asset directory, so reject it.
  const result = await sanitizeEmbeds('![[somewhere/a.png]]', { exists: async () => true });
  assert.equal(result.removed.length, 1, '没有前缀约束时必须拒绝');
  assert.match(result.removed[0].reason, /未配置资产目录/);

  const traversal = await sanitizeEmbeds('![[../a.png]]', { exists: async () => true });
  assert.equal(traversal.removed.length, 1, '穿越仍然要拦');
});

test('移除引用后不留下连续空行', async () => {
  const md = '第一段。\n\n![[../../x.png]]\n\n第二段。';
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(/\n{3,}/.test(result.markdown), false);
});

test('代码块内的图片语法同样被处理（不做例外）', async () => {
  // Embed syntax inside a code block may be an example in the note, but Obsidian can still render it as an embed,
  // so code-block placement is not a reason to bypass filtering. This test documents that security trade-off.
  const md = '```md\n![[../../Secret/x]]\n```';
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.markdown.includes('../../Secret'), false);
});

/* ---------------- Default deny: reject unrecognized syntax too (second blind review) ---------------- */

test('路径含空格时不能在检测中"消失"（上一版加个空格就能绕过）', async () => {
  // The previous Markdown regex used `[^)\s]+` and failed to match the entire embed when a path contained a space,
  // so the path was neither removed nor reported. An attacker could bypass the allowlist by inserting a space, with no diagnostic signal.
  const result = await sanitizeEmbeds('![](../../Secret/my notes.png)', {
    assetPrefix: PREFIX, exists: assetExists,
  });
  assert.equal(result.markdown.includes('Secret'), false, '含空格的越界路径必须被拦');
  assert.ok(result.removed.length >= 1, '必须留下记录');
});

test('HTML 嵌入标签整类拦截，且不留闭合残渣', async () => {
  const cases = [
    '<img src="../../Secret/x.png">',
    '<iframe src="../../Secret/x.html"></iframe>',
    '<embed src="../../Secret/x.png">',
    '<object data="../../Secret/x.png"></object>',
    '<video src="../../Secret/x.mp4"></video>',
  ];
  for (const md of cases) {
    const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
    assert.equal(result.markdown.includes('Secret'), false, `${md} 必须被拦`);
    assert.equal(/<\/\w+>/.test(result.markdown), false, `${md} 不得留下闭合残渣`);
  }
});

test('内联 SVG 一律移除（脚本载体）', async () => {
  for (const md of ['<svg onload="alert(1)"></svg>', '<svg/>', '<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>']) {
    const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
    assert.equal(/alert|<script/.test(result.markdown), false, `${md} 必须被移除`);
  }
});

test('引用式图片的地址定义行必须一并清掉', async () => {
  // Removing `![x][r]` while leaving `[r]: ../../Secret/x.png` behind
  // leaves the out-of-bound path in the note body. Reference definitions must be removed together with their uses.
  const md = '![x][r]\n\n[r]: ../../Secret/x.png';
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.markdown.includes('Secret'), false);
  assert.ok(result.removed.length >= 2, '图片与定义行都要记');
});

test('外部地址的引用式定义同样移除（正文图片必须是本地资产）', async () => {
  const md = '![x][r]\n\n[r]: https://evil.com/x.png';
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.markdown.includes('evil.com'), false);
});

test('未配置资产目录时一律拒绝（上一版整条检查失效）', async () => {
  // The previous implementation used `if (prefix && !startsWith(...))`, which skipped the entire check when prefix was empty,
  // again allowing any existing PNG in the vault to be embedded.
  const result = await sanitizeEmbeds('![[Video Notes/_assets/c/sha256-0123456789abcdef.png]]', {
    exists: async () => true,
  });
  assert.equal(result.removed.length, 1, '没有前缀就无法证明合法，必须拒绝');
  assert.match(result.removed[0].reason, /未配置资产目录/);
});

test('混合形态 + 路径穿越：整体移除，只剩占位说明', async () => {
  const result = await sanitizeEmbeds('![[../../Secret.md]](https://evil.com)', {
    assetPrefix: PREFIX, exists: assetExists,
  });
  assert.equal(result.markdown.includes('Secret'), false);
  assert.equal(result.markdown.includes('evil.com'), false);
  assert.match(result.markdown, /无法使用的图片引用/, '空正文要有可解释占位');
});

test('URL 编码的穿越尝试同样被拦', async () => {
  // %2e%2e%2f decodes to ../, but when treated as part of a filename it does not perform an actual traversal,
  // and must still be rejected because it does not exist under the asset directory and its form is suspicious.
  const result = await sanitizeEmbeds('![[Video Notes/_assets/c/a%2e%2e%2f%2e%2e%2fx.md]]', {
    assetPrefix: PREFIX, exists: async () => false,
  });
  assert.equal(result.removed.length, 1);
});

test('混合形态的 URL 必须剥掉，但合法 wiki 部分保留', async () => {
  const good = 'Video Notes/_assets/c/sha256-0123456789abcdef.png';
  const result = await sanitizeEmbeds(`![[${good}]](https://evil.com)`, {
    assetPrefix: PREFIX, exists: assetExists,
  });
  assert.equal(result.markdown.includes('evil.com'), false, 'URL 必须被剥掉');
  assert.ok(result.markdown.includes(good), '合法图片部分要保留');
  assert.equal(result.markdown, `![[${good}]]`, '应还原成干净的 wiki 引用');
});

test('前置 ./ 的路径会被规范化后判定（不因为写法不同就误杀）', async () => {
  const good = 'Video Notes/_assets/c/sha256-0123456789abcdef.png';
  const result = await sanitizeEmbeds(`![[./${good}]]`, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.removed.length, 0, './ 是等价写法，不该被拒');
  assert.equal(result.kept[0], good, '规范化后应与无前缀写法一致');
});

test('空白包裹的引用能被正确裁剪后判定', async () => {
  const result = await sanitizeEmbeds('![[ Video Notes/_assets/c/../../x.md ]]', {
    assetPrefix: PREFIX, exists: assetExists,
  });
  assert.equal(result.removed.length, 1);
  assert.equal(result.markdown.includes('x.md'), false);
});

test('多条混合形态并存时全部处理', async () => {
  const good = 'Video Notes/_assets/c/sha256-0123456789abcdef.png';
  const md = [
    `![[${good}]](https://a.com/1)`,
    `![[${good}]](https://b.com/2)`,
    '正文。',
  ].join('\n\n');
  const result = await sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists });
  assert.equal(result.markdown.includes('a.com'), false);
  assert.equal(result.markdown.includes('b.com'), false);
  assert.ok(result.markdown.includes('正文。'));
});

/* ---------------- Call-chain level: verify the filtering predicate itself (review round 1, P1-1) ---------------- */

test('hasEmbedSyntax 认得出 HTML 嵌入，不只看 Markdown 图片语法', () => {
  // The previous caller checked only `markdown.includes('![')`,
  // so a draft containing only HTML images bypassed the filter entirely and its HTML rules never ran.
  const cases = [
    '<img src="../../Secret/x.png">',
    '<iframe src="https://evil.com"></iframe>',
    '<object data="../../Secret/x.png"></object>',
    '![a](b.png)',
    '![[a.png]]',
    '![x][r]',
    '<svg onload="alert(1)"></svg>',
  ];
  for (const md of cases) {
    assert.equal(hasEmbedSyntax(md), true, `${md} 必须被认作嵌入语法`);
  }
});

test('没有嵌入语法的正文不会被误判（不浪费过滤，也不改正文）', () => {
  for (const md of ['', '普通正文。', '公式 $a^2+b^2=c^2$', '代码 `if (a<b)`', '列表\n- 一\n- 二']) {
    assert.equal(hasEmbedSyntax(md), false, `${JSON.stringify(md)} 不该被判为嵌入`);
  }
});

test('hasEmbedSyntax 不得留下 lastIndex 状态（否则下一次过滤会漏掉第一个命中）', () => {
  // Calling .test() on a global regular expression advances lastIndex, while sanitizeEmbeds uses matchAll starting from
  // that lastIndex. If the pre-check mutates the regex state, the first embed in the note can be silently skipped.
  const md = '![[../../Secret/a.png]]\n\n![[../../Secret/b.png]]';
  assert.equal(hasEmbedSyntax(md), true);
  // After the pre-check, the sanitizer must still begin at the first match.
  return sanitizeEmbeds(md, { assetPrefix: PREFIX, exists: assetExists }).then((result) => {
    assert.equal(result.markdown.includes('Secret'), false, '判据污染状态会让第一个嵌入漏拦');
    assert.equal(result.removed.length, 2);
  });
});

test('stripEmbeds 兜底剥离：正文保留，所有嵌入与地址定义行清除', () => {
  const md = [
    '重要推导：$\\nabla \\cdot \\vec{D} = \\rho_f$。',
    '',
    '![[../../Secret/凭据笔记]]',
    '![x](../../Secret/y.png)',
    '<iframe src="https://evil.com"></iframe>',
    '<img src="../../Secret/z.png">',
    '',
    '[r]: ../../Secret/def.png',
    '',
    '结论仍然成立。',
  ].join('\n');
  const result = stripEmbeds(md);
  assert.equal(/Secret|evil\.com/.test(result.markdown), false, '故障路径上任何嵌入都不得留下');
  assert.ok(result.markdown.includes('重要推导'), '正文必须保留');
  assert.ok(result.markdown.includes('结论仍然成立'), '正文必须保留');
  assert.ok(result.removed.length >= 4, '每条被移除的引用都要有记录');
  assert.ok(result.removed.every((item) => /兜底移除/.test(item.reason)), '原因必须说明这是故障兜底');
});
