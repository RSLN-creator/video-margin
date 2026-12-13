'use strict';

/**
 * Tests for license classification.
 *
 * These tests protect not merely recognition of Creative Commons licenses, but **default-deny behavior**:
 * Unparseable license information must become `unknown`; never allow an image just because it looks free to use.
 * A test that asserts the wrong outcome (classifying `unknown` as `open`) is more dangerous than no test at all,
 * so every unknown expression asserts both `status` and `requiresAttribution`.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  LICENSE_STATUS,
  NORMALIZED,
  classifyLicense,
  isUsableForNote,
  normalizeForMatch,
  checkUsage,
  parseLicenseVersion,
} = require('../domain/image-license');

const statusOf = (licenseName, extra = {}) => classifyLicense({ licenseName, ...extra }).status;

test('明确自由的许可判为 open', () => {
  const cases = [
    ['CC0', NORMALIZED.CC0],
    ['CC0 1.0 Universal', NORMALIZED.CC0],
    ['cc-0', NORMALIZED.CC0],
    ['Public Domain', NORMALIZED.PUBLIC_DOMAIN],
    ['public domain mark 1.0', NORMALIZED.PUBLIC_DOMAIN],
    ['公共领域', NORMALIZED.PUBLIC_DOMAIN],
    ['CC BY', NORMALIZED.CC_BY],
    ['CC-BY-4.0', NORMALIZED.CC_BY],
    ['cc by 3.0', NORMALIZED.CC_BY],
    ['Creative Commons Attribution 4.0', NORMALIZED.CC_BY],
    ['CC BY-SA', NORMALIZED.CC_BY_SA],
    ['CC BY-SA 4.0 International', NORMALIZED.CC_BY_SA],
  ];
  for (const [text, expected] of cases) {
    const result = classifyLicense({ licenseName: text });
    assert.equal(result.status, LICENSE_STATUS.OPEN, `${text} 应判 open，实际 ${result.status}`);
    assert.equal(result.normalized, expected, `${text} 归一化标识`);
  }
});

test('允许非商业使用但需署名的许可判为 permissive', () => {
  const cases = [
    ['CC BY-NC', NORMALIZED.CC_BY_NC],
    ['CC BY-NC 4.0', NORMALIZED.CC_BY_NC],
    ['CC BY-NC-SA', NORMALIZED.CC_BY_NC_SA],
    ['CC BY-NC-SA 3.0', NORMALIZED.CC_BY_NC_SA],
    ['CC BY-NC-ND', NORMALIZED.CC_BY_NC_ND],
    ['CC BY-ND', NORMALIZED.CC_BY_ND],
    ['GFDL', NORMALIZED.GFDL],
    ['GNU Free Documentation License 1.3', NORMALIZED.GFDL],
  ];
  for (const [text, expected] of cases) {
    const result = classifyLicense({ licenseName: text });
    assert.equal(result.status, LICENSE_STATUS.PERMISSIVE, `${text} 应判 permissive`);
    assert.equal(result.normalized, expected, `${text} 归一化标识`);
    assert.equal(result.requiresAttribution, true, `${text} 必须要求署名`);
  }
});

test('中文与全角写法同样能识别', () => {
  // CJK input methods often produce full-width letters and hyphens; NFKC normalization must make them equivalent to half-width forms.
  const fullwidth = classifyLicense({ licenseName: 'ＣＣ－ＢＹ－ＮＣ ４.０' });
  assert.equal(fullwidth.status, LICENSE_STATUS.PERMISSIVE);
  assert.equal(fullwidth.normalized, NORMALIZED.CC_BY_NC);

  const chinese = classifyLicense({ licenseName: '知识共享 署名-非商业性使用-相同方式共享 4.0' });
  assert.equal(chinese.status, LICENSE_STATUS.PERMISSIVE);
  assert.equal(chinese.normalized, NORMALIZED.CC_BY_NC_SA);

  const chineseOpen = classifyLicense({ licenseName: '知识共享 署名 4.0 国际' });
  assert.equal(chineseOpen.status, LICENSE_STATUS.OPEN);
  assert.equal(chineseOpen.normalized, NORMALIZED.CC_BY);
});

test('大小写与分隔符漂移不影响判定', () => {
  for (const text of ['cc by sa', 'CC-BY-SA', 'Cc_By_Sa', 'CC BY-SA 4.0 Unported']) {
    assert.equal(statusOf(text), LICENSE_STATUS.OPEN, `${text} 应判 open`);
  }
  assert.equal(normalizeForMatch('  CC  BY\tNC  '), 'cc by nc');
});

test('合理使用与保留权利判为 restricted', () => {
  const restricted = [
    ['Fair use', NORMALIZED.FAIR_USE],
    ['fair dealing', NORMALIZED.FAIR_USE],
    ['合理使用', NORMALIZED.FAIR_USE],
    ['All rights reserved', NORMALIZED.ALL_RIGHTS_RESERVED],
    ['All Rights Reserved © 2024', NORMALIZED.ALL_RIGHTS_RESERVED],
    ['版权所有', NORMALIZED.ALL_RIGHTS_RESERVED],
    ['保留所有权利，严禁转载', NORMALIZED.ALL_RIGHTS_RESERVED],
  ];
  for (const [text, expected] of restricted) {
    const result = classifyLicense({ licenseName: text });
    assert.equal(result.status, LICENSE_STATUS.RESTRICTED, `${text} 应判 restricted`);
    assert.equal(result.normalized, expected, `${text} 归一化标识`);
    assert.equal(result.requiresAttribution, false, `${text} 不可用，不涉及署名`);
  }
});

test('缺失许可一律 unknown，绝不乐观判成 open', () => {
  const empties = [
    {},
    { licenseName: '' },
    { licenseName: '   ' },
    { licenseName: null, licenseUrl: null },
    { pageUrl: 'https://example.com/a' },
  ];
  for (const input of empties) {
    const result = classifyLicense(input);
    assert.equal(result.status, LICENSE_STATUS.UNKNOWN, `${JSON.stringify(input)} 必须判 unknown`);
    assert.equal(result.normalized, NORMALIZED.UNKNOWN);
    assert.match(result.note, /人工确认/);
  }
});

test('无法解析的许可文本归 unknown 而不是猜成最宽松许可', () => {
  const unknown = [
    '详见页面底部说明',
    'CC',
    'creative commons',
    'see terms',
    '图片来自网络',
  ];
  for (const text of unknown) {
    assert.equal(statusOf(text), LICENSE_STATUS.UNKNOWN, `${text} 应判 unknown`);
  }
});

test('只标注版权归属而没有许可时归 unknown 而非 restricted', () => {
  // Having a rights holder does not mean use is explicitly prohibited. The outcomes differ: `unknown` requires human review, while `restricted` is rejected directly.
  const result = classifyLicense({ licenseName: 'Copyright 2024 某某大学' });
  assert.equal(result.status, LICENSE_STATUS.UNKNOWN);
  assert.equal(result.normalized, NORMALIZED.COPYRIGHT_ONLY);
  assert.match(result.note, /未给出任何使用许可/);
});

test('许可名称没写时退回许可链接识别', () => {
  const result = classifyLicense({
    licenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
  });
  assert.equal(result.status, LICENSE_STATUS.PERMISSIVE);
  assert.equal(result.normalized, NORMALIZED.CC_BY_NC_SA);
});

test('许可名称优先于许可链接，不被通用链接带偏', () => {
  // Sites often link to their own `/license` page; the license name is the provider's explicit declaration.
  const result = classifyLicense({
    licenseName: 'All rights reserved',
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
  });
  assert.equal(result.status, LICENSE_STATUS.RESTRICTED);
});

test('isUsableForNote：open 与 permissive 可用，unknown 需人工确认，restricted 拒绝', () => {
  const open = isUsableForNote(classifyLicense({ licenseName: 'CC0' }));
  assert.equal(open.ok, true);

  const permissive = isUsableForNote(classifyLicense({ licenseName: 'CC BY-NC' }));
  assert.equal(permissive.ok, true);
  assert.match(permissive.reason, /署名/);

  const unknown = isUsableForNote(classifyLicense({}));
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason, /人工确认/);

  const restricted = isUsableForNote(classifyLicense({ licenseName: 'All rights reserved' }));
  assert.equal(restricted.ok, false);
  assert.match(restricted.reason, /禁止/);
});

test('isUsableForNote 可直接接受状态字符串，非法状态按不可用处理', () => {
  assert.equal(isUsableForNote(LICENSE_STATUS.OPEN).ok, true);
  assert.equal(isUsableForNote(LICENSE_STATUS.PERMISSIVE).ok, true);
  assert.equal(isUsableForNote(LICENSE_STATUS.UNKNOWN).ok, false);
  assert.equal(isUsableForNote('whatever').ok, false);
  assert.equal(isUsableForNote(undefined).ok, false);
});

/* ---------------- Structured license conditions (review round 1, P2: status alone is insufficient) ---------------- */

test('分类结果带结构化条件，不再是"一个 status 解释全部"', () => {
  const by = classifyLicense({ licenseName: 'CC BY 4.0' });
  assert.deepEqual(by.conditions, {
    allowCommercial: true, allowModify: true, requiresAttribution: true, shareAlike: false,
  });
  assert.equal(by.licenseVersion, '4.0', '版本号必须解析出来，3.0 与 4.0 的条款不同');

  const nc = classifyLicense({ licenseName: 'CC BY-NC 4.0' });
  assert.equal(nc.conditions.allowCommercial, false, 'NC 必须体现为非商业限制');

  const nd = classifyLicense({ licenseName: 'CC BY-ND 4.0' });
  assert.equal(nd.conditions.allowModify, false, 'ND 必须体现为禁止演绎');

  const sa = classifyLicense({ licenseName: 'CC BY-SA 4.0' });
  assert.equal(sa.conditions.shareAlike, true, 'SA 必须体现为相同方式共享');
});

test('BY-ND / NC-SA / NC-ND / GFDL 四者的条件互不相同（上一版把它们压成同一个 permissive）', () => {
  const shape = (name) => classifyLicense({ licenseName: name }).conditions;
  const byNd = shape('CC BY-ND 4.0');
  const ncSa = shape('CC BY-NC-SA 4.0');
  const ncNd = shape('CC BY-NC-ND 4.0');
  const gfdl = shape('GFDL 1.3');

  assert.notDeepEqual(byNd, ncSa, 'BY-ND 与 NC-SA 的限制不是一回事');
  assert.notDeepEqual(ncSa, ncNd);
  assert.notDeepEqual(gfdl, byNd);

  // Each distinction must be represented in the correct field.
  assert.equal(byNd.allowModify, false);
  assert.equal(byNd.allowCommercial, true);
  assert.equal(ncSa.allowCommercial, false);
  assert.equal(ncSa.shareAlike, true);
  assert.equal(ncNd.allowModify, false);
  assert.equal(ncNd.allowCommercial, false);
  assert.equal(gfdl.shareAlike, true);
});

test('checkUsage：禁止演绎的图不得改动后使用（裁剪加标注就是改编）', () => {
  const nd = classifyLicense({ licenseName: 'CC BY-ND 4.0' }).conditions;
  const modified = checkUsage(nd, { personalStudy: true, modified: true });
  assert.equal(modified.ok, false);
  assert.match(modified.reason, /禁止演绎|ND/);

  // Allow unchanged use, but require attribution.
  const asIs = checkUsage(nd, { personalStudy: true, modified: false });
  assert.equal(asIs.ok, true);
  assert.ok(asIs.warnings.some((w) => /署名/.test(w)));
});

test('checkUsage：相同方式共享必须作为警告交给用户，不能自动决定', () => {
  const sa = classifyLicense({ licenseName: 'CC BY-SA 4.0' }).conditions;
  const verdict = checkUsage(sa, { personalStudy: true });
  assert.equal(verdict.ok, true);
  assert.ok(verdict.warnings.some((w) => /相同方式共享|整篇笔记/.test(w)),
    'copyleft 会传染到整篇笔记，必须显式告诉用户');
});

test('checkUsage：非商业许可在"非个人学习"用途下拒绝', () => {
  const nc = classifyLicense({ licenseName: 'CC BY-NC 4.0' }).conditions;
  assert.equal(checkUsage(nc, { personalStudy: false }).ok, false);
  assert.equal(checkUsage(nc, { personalStudy: true }).ok, true);
});

test('未知许可的条件是最严格的一档（默认拒绝）', () => {
  const unknown = classifyLicense({}).conditions;
  assert.equal(unknown.allowCommercial, false);
  assert.equal(unknown.allowModify, false);
  assert.equal(unknown.requiresAttribution, true);
  assert.equal(unknown.shareAlike, false);
});

test('解析不出许可时 conditions 仍然存在（调用方不必处理 undefined）', () => {
  assert.ok(classifyLicense({}).conditions);
  assert.ok(classifyLicense({ licenseName: '完全没听过的东西' }).conditions);
  assert.equal(checkUsage(null).ok, false, '条件缺失必须按不可用处处理');
});

test('署名信息进入说明，缺失时明确写出未提供', () => {
  const withAuthor = classifyLicense({ licenseName: 'CC BY', attribution: '张三 / 某大学' });
  assert.equal(withAuthor.requiresAttribution, true);
  assert.match(withAuthor.note, /必须署名：张三/);

  const withoutAuthor = classifyLicense({ licenseName: 'CC BY' });
  assert.match(withoutAuthor.note, /作者未提供/);

  // CC0 does not require attribution.
  const cc0 = classifyLicense({ licenseName: 'CC0' });
  assert.equal(cc0.requiresAttribution, false);
  assert.doesNotMatch(cc0.note, /必须署名/);
});

/* ---------------- Personal-study mode (added for the explicitly stated user purpose) ---------------- */

test('个人学习自用：许可未知也可用，但必须署名并要求保留来源', () => {
  const license = classifyLicense({});
  const strict = isUsableForNote(license);
  const personal = isUsableForNote(license, { personalStudy: true });

  assert.equal(strict.ok, false, '默认仍然拒绝：不能因为"可能自用"就全局放行');
  assert.equal(personal.ok, true, '显式开启个人自用后才放行');
  assert.equal(personal.requiresAttribution, true, '放行必须带署名/来源要求');
  assert.match(personal.reason, /待核实/, '必须标明许可待核实，而不是当作合规');
  assert.match(personal.reason, /个人学习自用/);
});

test('个人学习自用不能突破"明确禁止再利用"', () => {
  const restricted = classifyLicense({ licenseName: 'All rights reserved' });
  assert.equal(restricted.status, LICENSE_STATUS.RESTRICTED);
  for (const personalStudy of [false, true]) {
    const verdict = isUsableForNote(restricted, { personalStudy });
    assert.equal(verdict.ok, false, 'restricted 即使个人自用也拒绝');
  }
});

test('开放许可在两种档位下行为一致', () => {
  const cc0 = classifyLicense({ licenseName: 'CC0' });
  const a = isUsableForNote(cc0);
  const b = isUsableForNote(cc0, { personalStudy: true });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.requiresAttribution, false);
});

test('可用性判定总是返回 requiresAttribution 布尔值（供 UI 决定是否强制加来源）', () => {
  for (const input of [{ licenseName: 'CC0' }, { licenseName: 'CC BY' }, {}, { licenseName: 'All rights reserved' }]) {
    for (const personalStudy of [false, true]) {
      const verdict = isUsableForNote(classifyLicense(input), { personalStudy });
      assert.equal(typeof verdict.requiresAttribution, 'boolean', `${JSON.stringify(input)} 缺少 requiresAttribution`);
    }
  }
});
