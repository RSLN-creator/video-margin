'use strict';

/**
 * Runtime call-chain ownership contracts (Issue #19).
 *
 * The issue requires a real runtime architecture diagram and a call-chain description
 * that assign a clear owner to every active production path. The diagram lives in
 * `ARCHITECTURE.md §3.4`; these tests turn it into executable guardrails so later changes
 * cannot quietly move responsibilities back into `main.js` or bypass the single write
 * entry point.
 *
 * These assertions protect **layer ownership**, not the shape of individual functions.
 * Each test states that a call must belong to one layer and must not appear in another,
 * rather than matching a particular source line.
 *
 * These boundaries have already prevented three real regressions in this project:
 * coupling capture to generation (slow model calls caused segment loss), attaching
 * `allMediaViews` to the wrong object (captions were never refetched), and passing only
 * concept names into context (review-card answers were empty). Each looked connected
 * while the runtime path was actually broken.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** Remove comments and string-literal noise so assertions inspect executable code only. */
function codeOnly(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

test('采集只落盘：main.js 不得在采集回调里直接调模型或提交', () => {
  const main = codeOnly(read('main.js'));
  // `persistSegment` is the capture entry point; it only calls `toSegment` and `coordinator.ingest`.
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
  // A unit-conversion regression once labeled a frame at 24 seconds as 00:00 when the seconds-to-milliseconds factor of 1,000 was omitted.
  const main = codeOnly(read('main.js'));
  assert.match(main, /captureBridge\.toSegment\(/, 'main.js 必须通过 captureBridge 转换');
  const bridge = codeOnly(read('adapters/capture-bridge.js'));
  assert.match(bridge, /function toMs\(/, '换算函数必须在桥里');
  // The host must not apply another factor of 1,000 when constructing timestamps.
  assert.equal(/startMs:\s*Math\.round\([^)]*\*\s*1000/.test(main), false,
    'main.js 不应自行做秒→毫秒换算，否则两处口径会漂移');
});

test('Markdown 写入唯一入口：宿主与 application 都不得直接 vault.modify 正文', () => {
  const main = codeOnly(read('main.js'));
  const coordinator = codeOnly(read('application/pipeline-coordinator.js'));
  // The allowed write entry points are `notes.commit()` (which uses `NoteLedger` inside the adapter) and `updateNote` (host-side editing support).
  assert.match(coordinator, /this\.notes\.commit\(/, '提交必须经 notes.commit');
  assert.equal(/vault\.modify\(/.test(coordinator), false, 'application 层不得直接操作 vault');
  assert.equal(/vault\.modify\(/.test(main), false, '宿主也不得绕过 NoteLedger 直接改正文');
});

test('输出预算只能来自配置工厂', () => {
  for (const rel of ['adapters/obsidian-pipeline.js', 'main.js']) {
    const code = codeOnly(read(rel));
    // Probe exception: the ping profile also obtains its value from the factory, so this test forbids numeric literals.
    assert.equal(/max_tokens:\s*\d+/.test(code), false, `${rel} 不应再有预算字面量`);
  }
});

test('domain / ai / note 不得依赖 Obsidian', () => {
  // Apply the same criterion as the self-check command in IMPLEMENTATION_RULES.md, excluding comments.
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
  // A long-lived cache field would introduce a second source of truth.
  assert.equal(/this\.courseContext\s*=/.test(coordinator), false,
    'coordinator 不应长期持有 courseContext；索引必须可随时从正文重建');
});

test('复习卡由宿主命令触发，不进提交链', () => {
  const main = codeOnly(read('main.js'));
  const coordinator = codeOnly(read('application/pipeline-coordinator.js'));
  // Card generation is user-triggered and writes a separate file; it must not enter the automatic follow commit path.
  assert.match(main, /async makeReviewCards\(/, '必须由宿主提供生成命令');
  assert.equal(/study-units|note\/cards/.test(coordinator), false,
    'coordinator 不得生成复习卡：自动链路每 45 秒重写一次卡组会打断复习进度');
});

/* ------------------------------------------------------------------ */
/* Keep the entry point focused on its responsibilities (Issue #19): enforce the structure itself. */
/* ------------------------------------------------------------------ */

/*
 * Why assert what a file must not contain instead of only asserting that modules exist?
 * The most common regression after extraction is not deleting a module; it is **moving
 * its logic back into the host**. `main.js` then becomes a large file that does everything,
 * while all behavior tests still pass because they test functionality, not ownership.
 * These assertions guard that ownership boundary.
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
  // Defaults must have one authoritative definition; the host may only reference it.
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
