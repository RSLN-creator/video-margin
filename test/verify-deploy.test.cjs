'use strict';

/**
 * Classification logic for the deployment-reconciliation tool (`tools/verify-deploy.cjs`).
 *
 * Why these tests matter: they prevent a failure mode where **everything appears healthy but the work has no effect**:
 * the plugin installed in the production vault may differ from the repository build even when both `manifest.json` files report the same version.
 * Observed case: the production vault had a 169 KB `main.js` (1.x monolith), while the repository built a 710 KB 2.0 bundle.
 * Both reported version 0.4.12. Without reconciliation, source fixes had no effect on what users actually ran.
 *
 * Test only the classification logic here without touching a real vault. Incorrect classification can cause two serious false conclusions:
 *   - Classifying 2.x as 1.x falsely reports that the plugin was not upgraded, prompting an unnecessary overwrite installation.
 *   - Classifying 1.x as 2.x falsely reports that the installation matches, leaving the user on the old version.
 *
 * The second case is especially dangerous, so a dedicated test ensures that historical syntax mentioned in comments is not treated as an 1.x fingerprint.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { detectGeneration, V1_MARKERS, V2_MARKERS } = require('../tools/verify-deploy.cjs');

/** Create 2.x-like source with coordinators, a ledger, and an assembler, while **mentioning legacy syntax in comments**. */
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

/** Create 1.x-like source containing only legacy helpers and no 2.0 modules. */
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
  // This reproduces an observed case: 2.0 comments intentionally record that the old implementation used `generateSegment`.
  // Matching raw source would treat the comment as executable code and misclassify 2.x as 1.x.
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
  // If the same string is treated as both an 1.x and 2.0 fingerprint, the classifier becomes ambiguous and its result cannot be trusted.
  const overlap = V2_MARKERS.filter((marker) => V1_MARKERS.includes(marker));
  assert.deepEqual(overlap, [], `标记集合重叠：${JSON.stringify(overlap)}`);
});
