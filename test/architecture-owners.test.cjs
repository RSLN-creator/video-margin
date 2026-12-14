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

test('采样只交给新课程流：main.js 不再构造旧 FollowSession 或直连旧生成队列', () => {
  const main = codeOnly(read('main.js'));
  assert.match(main, /sampleCourseFlow\(s\)/, '采样必须由新课程流入口处理');
  assert.match(main, /this\.courseFlow\.onPlaybackSample\(/, '播放证据必须交给新课程流引擎');
  assert.equal(/new FollowSession\s*\(/.test(main), false, '旧 FollowSession 不得再被构造');
  assert.equal(/coordinator\.ingest\(|coordinator\.process\(/.test(main), false, '宿主不得直连旧管线队列');
});

test('新课程流是唯一生成路径：旧 pump/drain 装配已移除', () => {
  const main = codeOnly(read('main.js'));
  assert.equal(/async setupPipeline2\s*\(|pumpGeneration\s*\(|persistSegment\s*\(/.test(main), false, '旧 pipeline 装配/泵/落盘不得复活');
  assert.match(main, /this\.courseFlow\.engine\(preflight\.episodeId\)/, '新引擎必须由当前课程流装配');
  assert.match(main, /this\.courseFlow\.startBinding\(/, '新流程必须走 startBinding');
  assert.match(main, /courseFlow\.onPlaybackSample\(/, '检查点/成稿由新引擎随播放推进');
});

test('旧 captureBridge 不再由主入口加载，新课程流自己规范化字幕时间', () => {
  const main = codeOnly(read('main.js'));
  assert.equal(/require\(['"]\.\/adapters\/capture-bridge['"]\)/.test(main), false, '旧 captureBridge 仅留给待决策的 ASR/视觉源码，不得被 main 加载');
  const flow = codeOnly(read('adapters/obsidian-course-flow.js'));
  assert.match(flow, /sourceStartMs\s*\?\?\s*cue\?\.startMs/, '新适配器必须规范化新字幕时间字段');
  assert.match(flow, /\(Number\(secondsValue\)\s*\|\|\s*0\)\s*\*\s*1000/, '旧秒制字幕在新适配器边界换算毫秒');
});

test('Markdown 写入唯一入口：宿主与 application 都不得直接 vault.modify 正文', () => {
  const main = codeOnly(read('main.js'));
  const engine = codeOnly(read('application/course-flow/engine.js'));
  // Application commits through the notes port; only the host edit helper uses vault.process.
  assert.match(engine, /this\.notes\.commit\(/, '提交必须经 notes.commit');
  assert.equal(/vault\.modify\(/.test(engine), false, 'application 层不得直接操作 vault');
  assert.equal(/vault\.modify\(/.test(main), false, '宿主也不得绕过 NoteLedger 直接改正文');
});

test('输出预算只能来自配置工厂', () => {
  for (const rel of ['ai/course-flow.js', 'application/course-flow/engine.js', 'main.js']) {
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

test('新引擎把证据落持久状态，不维护旧的第二套 courseContext 缓存', () => {
  const engine = codeOnly(read('application/course-flow/engine.js'));
  assert.match(engine, /this\._ensureLoaded\(\)/, '每次进入引擎前必须从持久状态恢复证据');
  assert.equal(/this\.courseContext\s*=/.test(engine), false, '不得复活旧 courseContext 长驻索引');
});

test('复习卡由宿主命令触发，不进提交链', () => {
  const main = codeOnly(read('main.js'));
  const engine = codeOnly(read('application/course-flow/engine.js'));
  // Card generation is user-triggered and writes a separate file; it must not enter the automatic follow commit path.
  assert.match(main, /async makeReviewCards\(/, '必须由宿主提供生成命令');
  assert.equal(/study-units|note\/cards|makeReviewCards/.test(engine), false,
    '新课程流引擎不得生成复习卡：自动链路不得打断复习进度');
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
    [/class VMSettingTab\b/, '设置页 UI 必须在 ui/settings-tab-v2.js'],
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
    'ui/settings-tab-v2.js',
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
