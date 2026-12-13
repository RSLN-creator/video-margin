'use strict';

/**
 * Regression tests for the documentation-count gate.
 *
 * This module verifies that `tools/test-counts.cjs --check-docs` actually catches documentation drift,
 * rather than merely trusting the script's own claim. Create a temporary documentation root on the real filesystem,
 * and test only user-observable gate behavior: the exit code and reported file/line location.
 *
 * Data flow:
 *   Temporary directory containing README, ARCHITECTURE, ACCEPTANCE, and `docs/g0-*.md`.
 *   → Run `--check-docs --counts <fixed values> --docs-root <temporary directory>` in a child process.
 *   → Assert the exit code and file/line details in stderr/stdout.
 *
 * Non-negotiable constraints:
 *   1. Never write to real repository documentation; editing and reverting it can race with concurrent CI jobs.
 *   2. Test the actual CLI in a child process, not a function imported and re-evaluated in-process.
 *      The latter cannot prove that the command actually exits with a non-zero status.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const CLI = path.resolve(__dirname, '..', 'tools', 'test-counts.cjs');

/** Use fixed counts so assertions do not depend on the actual test count on this machine. */
const COUNTS = '53,887,28,59';

const CLEAN_POINTER = '项数以 `node tools/test-counts.cjs` 为准。';

const CLEAN_DOC = `# 文档

${CLEAN_POINTER}
`;

const CLEAN_ARCH = `# 架构

## 1. 六层架构

### 1.1 边界

### 1.2 模块

### 1.3 素材层

### 1.4 存储归属

### 1.4.1 提交认账

### 1.5 资产身份

测试口径以 \`node tools/test-counts.cjs\` 为准。
`;

function makeDocsRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-docs-'));
  for (const [name, content] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return root;
}

/** Run the gate and return its exit code and combined output. Do not reuse a shell, avoiding Windows/Linux differences. */
function runCheckDocs(root) {
  try {
    const stdout = execFileSync(process.execPath, [
      CLI, '--check-docs', '--counts', COUNTS, '--docs-root', root,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { code: 0, output: stdout };
  } catch (error) {
    return { code: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

test('文档只写取数指针时门禁通过', () => {
  const root = makeDocsRoot({
    'README.md': CLEAN_DOC,
    'ARCHITECTURE.md': CLEAN_ARCH,
    'ACCEPTANCE.md': CLEAN_DOC,
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 0, `应当通过，实际输出：\n${result.output}`);
});

test('手抄测试数导致退出码非 0，并指出文件与行号', () => {
  const root = makeDocsRoot({
    'README.md': `${CLEAN_POINTER}\n`,
    'ARCHITECTURE.md': CLEAN_ARCH,
    'ACCEPTANCE.md': `# 验收\n\n**门槛**：\`npm run test:core\` 实测 831 项。\n\n${CLEAN_POINTER}\n`,
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 1, '手抄测试数必须让 CI 失败');
  assert.match(result.output, /ACCEPTANCE\.md:3/, `未指出定位：\n${result.output}`);
  assert.match(result.output, /831 项/, '未回显被拦下的原文');
});

test('手抄值恰好等于实测值也拦（碰巧正确是下一次漂移的起点）', () => {
  const root = makeDocsRoot({
    'README.md': `# README\n\n${CLEAN_POINTER}\n\n核心测试 940 项。\n`,
    'ARCHITECTURE.md': CLEAN_ARCH,
    'ACCEPTANCE.md': CLEAN_DOC,
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 1, '等于实测值的手抄数同样必须被拦');
  assert.match(result.output, /940 项/);
});

test('文档缺少取数指针时门禁失败', () => {
  const root = makeDocsRoot({
    'README.md': '# README\n\n没有任何取数说明。\n',
    'ARCHITECTURE.md': CLEAN_ARCH,
    'ACCEPTANCE.md': CLEAN_DOC,
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 1);
  assert.match(result.output, /README\.md.*取数指针/, `未报指针缺失：\n${result.output}`);
});

test('ARCHITECTURE 的 1.x 编号乱序或重复时门禁失败', () => {
  const broken = CLEAN_ARCH
    .replace('### 1.3 素材层', '### 1.4 素材层')
    .replace('### 1.4 存储归属', '### 1.3 存储归属');
  const root = makeDocsRoot({
    'README.md': CLEAN_DOC,
    'ARCHITECTURE.md': broken,
    'ACCEPTANCE.md': CLEAN_DOC,
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 1);
  assert.match(result.output, /ARCHITECTURE\.md:\d+ .*编号/, `未报编号问题：\n${result.output}`);
});

test('带日期的脚本输出快照不算手抄', () => {
  const root = makeDocsRoot({
    'README.md': `${CLEAN_POINTER}\n`,
    'ARCHITECTURE.md': CLEAN_ARCH,
    'ACCEPTANCE.md': `# 验收\n\n2026-12-08T06:38:48Z 的实测快照：\n\n\`\`\`\nnpm run test:core 合计  940 项\n\`\`\`\n\n${CLEAN_POINTER}\n`,
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 0, `历史快照不该被判违规：\n${result.output}`);
});

test('docs/g0-*.md 基线文档也在扫描范围内', () => {
  const root = makeDocsRoot({
    'README.md': CLEAN_DOC,
    'ARCHITECTURE.md': CLEAN_ARCH,
    'ACCEPTANCE.md': CLEAN_DOC,
    'docs/g0-baseline.md': `# 基线\n\n核心 940 项（没有指针）。\n`,
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 1);
  assert.match(result.output, /docs\/g0-baseline\.md/, `未扫描 g0 基线文档：\n${result.output}`);
});

test('docs/g1-*.md 等后续阶段文档同样在扫描范围内', () => {
  // Original gap: the gate initially recognized only `g0-`, so newly written delivery records immediately became another source of drift.
  // Those records also contain test counts but were not checked. This test ensures that every phase prefix is scanned.
  const root = makeDocsRoot({
    'README.md': CLEAN_DOC,
    'ARCHITECTURE.md': CLEAN_ARCH,
    'ACCEPTANCE.md': CLEAN_DOC,
    'docs/g1-delivery.md': `# 交付\n\n本轮新增 55 项。\n`,
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 1, 'g1 交付记录里的手抄数必须被拦');
  assert.match(result.output, /docs\/g1-delivery\.md/, `未扫描 g1 交付文档：\n${result.output}`);
});

test('历史阶段记录（p2-/q3-/s6- 等）不扫，改它们等于篡改历史', () => {
  // `p2/q3/s6` are historical snapshots and must not be rewritten as the test suite grows.
  // Including them in the gate would force historical counts to be rewritten, which is incorrect.
  const root = makeDocsRoot({
    'README.md': CLEAN_DOC,
    'ARCHITECTURE.md': CLEAN_ARCH,
    'ACCEPTANCE.md': CLEAN_DOC,
    'docs/p2-course-regression.md': '# 历史\n\n当时实测 831 项。\n',
    'docs/q3-external-image.md': '# 历史\n\n当时实测 887 项。\n',
    'docs/s6-runtime-closure.md': '# 历史\n\n当时实测 902 项。\n',
  });
  const result = runCheckDocs(root);
  assert.equal(result.code, 0, `历史阶段记录不该被扫：\n${result.output}`);
});

test('不带 --check-docs 时的输出形状保持不变', () => {
  // Render with fixed measurements instead of running the real suite; a shape assertion must not also execute all 940 tests.
  const { formatSummary } = require('../tools/test-counts.cjs');
  const text = formatSummary({
    generatedAt: '2026-12-08T00:00:00.000Z',
    logic: { tests: 53, pass: 53, fail: 0 },
    node: { tests: 887, pass: 887, fail: 0 },
    coreTotal: 940,
    future: { tests: 28, pass: 28, fail: 0 },
    fileCounts: { inScripts: 59, onDisk: 59, consistent: true, missing: [], phantom: [] },
    ok: true,
    failures: [],
  });
  assert.equal(text, [
    '取数时刻：2026-12-08T00:00:00.000Z',
    '',
    '逻辑测试（test/logic.test.cjs）  53 项  通过 53  失败 0',
    'Node 测试（node --test）         887 项  通过 887  失败 0',
    '─────────────────────────────────────────────',
    'npm run test:core 合计           940 项',
    'npm run test:future              28 项  通过 28  失败 0',
    '',
    '测试文件：脚本引用 59 个 / 磁盘 59 个  ✅ 一致',
    '',
    '✅ 全部通过，口径自洽',
    '',
  ].join('\n'));
});


test('CI report reader parses the single execution and keeps future failures non-blocking', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { readTestReports } = require('../tools/test-counts.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-test-reports-'));
  fs.writeFileSync(path.join(dir, 'core.log'), [
    '53 passed, 0 failed, 53 total',
    'ℹ tests 887',
    'ℹ pass 887',
    'ℹ fail 0',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'future.log'), 'ℹ tests 28\nℹ pass 26\nℹ fail 2\n');
  fs.writeFileSync(path.join(dir, 'core.exit'), '0\n');
  fs.writeFileSync(path.join(dir, 'future.exit'), '1\n');
  const result = readTestReports(dir);
  assert.equal(result.logic.tests, 53);
  assert.equal(result.node.tests, 887);
  assert.equal(result.coreTotal, 940);
  assert.equal(result.future.fail, 2);
  assert.equal(result.exitCodes.future, 1);
  assert.equal(result.exitCodes.logic, 0);
  assert.equal(result.ok, true, 'future failure must remain diagnostic, not blocking');

  // A Node Core failure must block the aggregate gate without being mislabeled
  // as a failure in the separately reported logic suite.
  fs.writeFileSync(path.join(dir, 'core.log'), [
    '53 passed, 0 failed, 53 total',
    'ℹ tests 887',
    'ℹ pass 886',
    'ℹ fail 1',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'core.exit'), '1\n');
  const nodeFailure = readTestReports(dir);
  assert.equal(nodeFailure.logic.fail, 0);
  assert.equal(nodeFailure.node.fail, 1);
  assert.equal(nodeFailure.exitCodes.logic, 0);
  assert.equal(nodeFailure.exitCodes.core, 1);
  assert.equal(nodeFailure.ok, false, 'Core failure must still block the aggregate gate');
});
