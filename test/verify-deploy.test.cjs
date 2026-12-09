'use strict';

/**
 * 部署对账工具（`tools/verify-deploy.cjs`）的判别逻辑。
 *
 * 为什么这组测试重要：它防的是一类**看起来没问题、实际全部白干**的失效——
 * 正式库装的插件与仓库构建不是同一个东西，而两边的 `manifest.json` 版本号相同。
 * 真实案例：正式库 `main.js` 169 KB（1.x 单文件），仓库构建 710 KB（2.0），
 * 两者都自称 0.4.12。没有对账时，所有代码修复对用户零影响。
 *
 * 这里只测判别逻辑（不碰真实库），因为判别错了会导致两种严重误判：
 *   - 把 2.x 判成 1.x → 谎报"没升级"，逼用户做一次不必要的覆盖安装；
 *   - 把 1.x 判成 2.x → 谎报"已一致"，用户继续用在旧版上。
 *
 * 第二条尤其危险，所以必须有一条用例专门锁"注释里的历史写法不算 1.x 特征"。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const { detectGeneration, V1_MARKERS, V2_MARKERS } = require('../tools/verify-deploy.cjs');

/** 造一份像 2.x 的源码：有协调器、账本、组装器，且**注释里提到旧写法**。 */
function v2Source() {
  return [
    "'use strict';",
    'const { createPipeline2 } = require("./adapters/obsidian-pipeline");',
    '// 历史：这里曾经是 `generate: pipeline2 ? ingestIntoSegment : generateSegment`，',
    '// 也就是两套架构长期并存。旧 generateSegment 已删除。',
    "const { PipelineCoordinator } = require('./application/pipeline-coordinator');",
    "const { JobStore } = require('./infrastructure/job-store');",
    "const assembler = require('./note/markdown-assembler');",
    "const { rebuildFromMarkdown } = require('./domain/course-context');",
    'class Plugin { setup() { this.p = createPipeline2({}); } }',
  ].join('\n');
}

/** 造一份像 1.x 的源码：只有旧 helper，没有 2.0 模块。 */
function v1Source() {
  return [
    "'use strict';",
    'async function collectEvidence(job, model, signal) { /* ... */ }',
    'function noteInput(evidence, settings) { /* ... */ }',
    'async generateSegment(binding, from, to) { /* ... */ }',
    'class Plugin { async start() { await this.generateSegment(); } }',
  ].join('\n');
}

test('2.x 源码被判成 2.x', () => {
  const result = detectGeneration(v2Source());
  assert.equal(result.generation, '2.x', `实得 ${result.generation}；2.0 标记 ${JSON.stringify(result.v2)}`);
  assert.ok(result.v2.length >= 3, '应识别出多个 2.0 标记');
});

test('注释里提到的旧写法不得把 2.x 判成 1.x', () => {
  // 这条是真实踩到的：2.0 的注释刻意记录"旧写法曾经是 generateSegment"，
  // 用原文匹配会把它当成可执行代码，于是把 2.x 误报成 1.x。
  const source = v2Source();
  assert.match(source, /generateSegment/, '前置条件：源码注释里确实出现了旧名字');
  const result = detectGeneration(source);
  assert.equal(result.generation, '2.x', '注释不是可执行代码');
  assert.deepEqual(result.v1, [], `注释里的旧名字不该被列入 1.x 标记，实得 ${JSON.stringify(result.v1)}`);
});

test('1.x 源码被判成 1.x，并列出命中的特征', () => {
  const result = detectGeneration(v1Source());
  assert.equal(result.generation, '1.x');
  assert.ok(result.v1.length >= 1, '必须能说出命中了哪些旧特征，便于人核对');
  assert.ok(result.v1.every((marker) => V1_MARKERS.includes(marker)));
});

test('既无 2.0 也无 1.x 特征时判 unknown，不硬猜', () => {
  const result = detectGeneration('const x = 1;');
  assert.equal(result.generation, 'unknown',
    '认不出来就说认不出来；硬猜成 2.x 会让用户以为已升级');
});

test('空输入不抛错', () => {
  for (const input of ['', null, undefined]) {
    assert.doesNotThrow(() => detectGeneration(input));
    assert.equal(detectGeneration(input).generation, 'unknown');
  }
});

test('两种代际的标记集合互不重叠', () => {
  // 若同一字符串同时是 1.x 与 2.0 特征，判别会摇摆，结论不可信。
  const overlap = V2_MARKERS.filter((marker) => V1_MARKERS.includes(marker));
  assert.deepEqual(overlap, [], `标记集合重叠：${JSON.stringify(overlap)}`);
});

test('manifest 符合社区提交规则（Obsidian 插件审核口径）', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));
  assert.match(manifest.id, /^[a-z0-9-_]+$/);
  assert.ok(!/obsidian/i.test(manifest.id), 'id 不能包含 obsidian');
  assert.ok(!/plugin$/i.test(manifest.id), 'id 不能以 plugin 结尾');
  assert.ok(!/obsidian/i.test(manifest.name), 'name 不能包含 Obsidian');
  assert.ok(!/plugin/i.test(manifest.name), 'name 不能包含 Plugin');
  // 本机全局 obsidian skill 的命名规则；官方提交页未单列，保留为防回归。
  assert.ok(!/^ob/i.test(manifest.name), 'name 不能以 ob 开头（Ob 是 Obsidian 的一部分）');
  const description = String(manifest.description || '');
  assert.ok([...description].length >= 10 && [...description].length <= 250, '描述必须 10–250 字符');
  // 社区审核只接受 ASCII .!?；中文句号 。 会被拒，因此 manifest 用半角句点。
  assert.match(description, /[.!?]$/, '描述必须以 . ! ? 收尾');
  assert.ok(!/obsidian/i.test(description), '描述不能包含 Obsidian');
  assert.ok(!description.toLowerCase().startsWith(String(manifest.name).toLowerCase()), '描述不能以插件名开头');
  assert.ok(!/this plugin|this tool|this extension|a plugin (that|for|to)/i.test(description), '描述不能自指');
});
