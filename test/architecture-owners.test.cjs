'use strict';

/**
 * 运行时调用链的 owner 约定（Issue #19）。
 *
 * issue 要求"一张真实运行时架构图和一份调用链说明，所有当前生产路径均有明确 owner"。
 * 图写在 `ARCHITECTURE.md §3.4`；这一组把它变成可执行的守门项，
 * 防止后续改动悄悄把职责搬回 main.js 或绕过唯一写入口。
 *
 * 这一组断言的是**层级归属**，不是"某个函数长什么样"。所以每条都用
 * "这个调用必须出现在这一层、不能出现在那一层"来表达，而不是匹配某一行文本。
 *
 * 为什么值得守：本项目已经因为这些接缝出过三次真缺陷——
 * 采集与生成串成一条（模型慢就丢段）、`allMediaViews` 挂错对象（字幕永不重取）、
 * 上下文只取术语名（复习卡答案全空）。三者都是"看起来接上了、实际没接"。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 去掉注释与字符串字面量里的干扰，只看真实代码。 */
function codeOnly(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

test('采集只落盘：main.js 不得在采集回调里直接调模型或提交', () => {
  const main = codeOnly(read('main.js'));
  // 采集入口是 persistSegment：它只做 toSegment + coordinator.ingest
  const persist = main.slice(main.indexOf('async persistSegment('));
  const body = persist.slice(0, persist.indexOf('\n  async pumpGeneration'));
  assert.ok(body.length > 0, 'persistSegment 必须存在');
  assert.match(body, /coordinator\.ingest\(/, '落盘必须走 coordinator.ingest');
  assert.equal(/model\.generate\(|coordinator\.process\(|notes\.commit\(/.test(body), false,
    '落盘阶段不得请求模型或提交笔记：那会把生成速度绑到采集速度上（曾导致队列满丢段）');
});

test('生成由持久账本驱动：pumpGeneration 存在且走 drain', () => {
  const main = codeOnly(read('main.js'));
  const idx = main.indexOf('pumpGeneration(');
  assert.ok(idx > 0, '必须有独立的后台生成泵');
  const pump = main.slice(idx);
  const body = pump.slice(0, pump.indexOf('\n  async ingestIntoSegment'));
  assert.match(body, /\.drain\(/, '生成泵必须从账本排空（drain），而不是逐段直接 process');
  assert.match(body, /afterSegmentCommitted/, '成功结果必须触发落笔后收尾');
});

test('秒转毫秒只在 captureBridge 一处完成', () => {
  // 单位换算是本项目踩过的坑：漏乘 1000 会让第 24 秒的画面标成 00:00。
  const main = codeOnly(read('main.js'));
  assert.match(main, /captureBridge\.toSegment\(/, 'main.js 必须通过 captureBridge 转换');
  const bridge = codeOnly(read('adapters/capture-bridge.js'));
  assert.match(bridge, /function toMs\(/, '换算函数必须在桥里');
  // 宿主侧不得自己再乘一次 1000 来构造时间
  assert.equal(/startMs:\s*Math\.round\([^)]*\*\s*1000/.test(main), false,
    'main.js 不应自行做秒→毫秒换算，否则两处口径会漂移');
});

test('Markdown 写入唯一入口：宿主与 application 都不得直接 vault.modify 正文', () => {
  const main = codeOnly(read('main.js'));
  const coordinator = codeOnly(read('application/pipeline-coordinator.js'));
  // 允许的写入口是 notes.commit()（适配器内部走 NoteLedger）与 updateNote（宿主编辑辅助）。
  assert.match(coordinator, /this\.notes\.commit\(/, '提交必须经 notes.commit');
  assert.equal(/vault\.modify\(/.test(coordinator), false, 'application 层不得直接操作 vault');
  assert.equal(/vault\.modify\(/.test(main), false, '宿主也不得绕过 NoteLedger 直接改正文');
});

test('输出预算只能来自配置工厂', () => {
  for (const rel of ['adapters/obsidian-pipeline.js', 'main.js']) {
    const code = codeOnly(read(rel));
    // 探测类例外：ping 档位本身给的值也是从工厂取的，因此这里禁止的是数字字面量
    assert.equal(/max_tokens:\s*\d+/.test(code), false, `${rel} 不应再有预算字面量`);
  }
});

test('domain / ai / note 不得依赖 Obsidian', () => {
  // 与 IMPLEMENTATION_RULES.md 的自查命令同一判据，但排除注释。
  const dirs = ['domain', 'ai', 'note'];
  for (const dir of dirs) {
    for (const file of fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith('.js'))) {
      const rel = `${dir}/${file}`;
      const code = codeOnly(read(rel));
      assert.equal(/require\('obsidian'\)/.test(code), false, `${rel} 不得 require('obsidian')`);
      if (dir === 'domain') {
        assert.equal(/\bdocument\.(querySelector|createElement|body)/.test(code), false,
          `${rel} 属 domain 层，不得访问 DOM`);
      }
    }
  }
});

test('上下文每段从正文重建，不维护长驻索引（避免两个事实来源）', () => {
  const coordinator = codeOnly(read('application/pipeline-coordinator.js'));
  assert.match(coordinator, /rebuildFromMarkdown\(/, '生成前必须从正文重建上下文');
  // 若出现长驻缓存字段，就说明有人引入了第二个事实来源
  assert.equal(/this\.courseContext\s*=/.test(coordinator), false,
    'coordinator 不应长期持有 courseContext；索引必须可随时从正文重建');
});

test('复习卡由宿主命令触发，不进提交链', () => {
  const main = codeOnly(read('main.js'));
  const coordinator = codeOnly(read('application/pipeline-coordinator.js'));
  // 卡片是用户主动动作：它写独立文件，不能混进自动跟随的提交路径
  assert.match(main, /async makeReviewCards\(/, '必须由宿主提供生成命令');
  assert.equal(/study-units|note\/cards/.test(coordinator), false,
    'coordinator 不得生成复习卡：自动链路每 45 秒重写一次卡组会打断复习进度');
});

/* ------------------------------------------------------------------ */
/* 主入口按职责收敛（Issue #19）：结构本身成为守门项                    */
/* ------------------------------------------------------------------ */

/*
 * 为什么要断言"文件里不该有什么"，而不是只断言"模块存在"：
 * 拆分最常见的退化不是删掉模块，而是**把逻辑又写回宿主**。
 * 一旦回去，main.js 会重新变成什么都做的巨型文件，而所有行为测试仍然全绿——
 * 因为它们测的是功能，不测归属。这组断言就是归属的守门项。
 */

test('宿主入口不再承载设置页、预览与适配器实现', () => {
  const main = codeOnly(read('main.js'));
  for (const [pattern, what] of [
    [/class VMSettingTab\b/, '设置页 UI 必须在 ui/settings-tab.js'],
    [/class NotePreview\b/, '笔记预览 Modal 必须在 ui/note-preview.js'],
    [/class MediaAdapter\b/, '媒体适配器必须在 adapters/obsidian-media.js'],
    [/class ModelAdapter\b/, '模型适配器必须在 adapters/obsidian-model.js'],
    [/class Secrets\b/, '密钥库适配器必须在 adapters/obsidian-secrets.js'],
    [/class CaptureAdapter\b/, '取帧适配器必须在 adapters/obsidian-capture.js'],
  ]) {
    assert.equal(pattern.test(main), false, what);
  }
});

test('设置默认值与提示词只有一份权威定义', () => {
  const main = codeOnly(read('main.js'));
  const schema = codeOnly(read('ui/settings-schema.js'));
  // 出厂默认只能定义一次；宿主只允许引用
  assert.match(schema, /^const DEFAULTS = \{/m, 'DEFAULTS 必须定义在 ui/settings-schema.js');
  assert.equal(/^const DEFAULTS\s*=/m.test(main), false, '宿主不得再定义一份 DEFAULTS');
  assert.equal(/^const DEFAULT_PROMPT\s*=/m.test(main), false, '宿主不得再定义一份出厂提示词');
  assert.match(main, /require\('\.\/ui\/settings-schema'\)/, '宿主必须从 schema 模块引用');
});

test('新拆出的模块不反向依赖宿主入口（避免循环 require）', () => {
  for (const rel of [
    'ui/settings-tab.js',
    'ui/settings-schema.js',
    'ui/note-preview.js',
    'adapters/obsidian-media.js',
    'adapters/obsidian-capture.js',
    'adapters/obsidian-secrets.js',
    'adapters/obsidian-model.js',
  ]) {
    const code = codeOnly(read(rel));
    assert.equal(/require\('\.\.\/main\.js'\)/.test(code), false,
      `${rel} 不得 require 宿主入口：那会形成循环依赖，构建时才会炸`);
  }
});
