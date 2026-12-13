'use strict';

/**
 * Test-count reporting and documentation consistency gate.
 *
 * This module is the single source of test-count data for `npm run test:core` and `test:future`,
 * plus a documentation gate. The default mode reports measured counts; `--check-docs` validates that
 * documentation points to this script instead of hard-coding totals, and checks ARCHITECTURE section numbering.
 *
 * Data flow:
 * - Read the actual scripts from package.json.
 * - Execute `node test/logic.test.cjs` and the `node --test` command as separate suites.
 * - Read each suite's count summary and derive coreTotal from both results.
 * - Print the report or JSON; `--check-docs` also scans documentation and returns violations.
 *
 * Invariants:
 * 1. With no arguments, preserve the exact historical output format used by CI and documentation.
 * 2. The real package.json scripts are the only command definitions; do not duplicate the command list here.
 * 3. A failed test suite is a failed result. This reporter is also an acceptance gate, not a counter only.
 * 4. Documentation must not hard-code test totals. A previous manual count omitted an entire suite and propagated
 *    the wrong number into three separate documents.
 *
 * Why this exists: an earlier manual count used `npm run test:core | Select-String` against the Node test summary.
 * That summary omitted 53 assertions printed by `node test/logic.test.cjs`, because the two commands use
 * different output formats. The documentation stayed 53 tests low across three files until independent review
 * caught the discrepancy.
 *
 * Test counts must therefore come from this script. The script alone is not enough because stale numbers remain
 * in prose; `--check-docs` makes documentation consistency a CI gate (issue #4).
 *
 * Usage:
 *   node tools/test-counts.cjs                    # print summary in the historical format
 *   node tools/test-counts.cjs --json             # machine-readable report
 *   node tools/test-counts.cjs --check-docs       # measure tests and validate documentation
 *   node tools/test-counts.cjs --report-dir <dir> --check-docs  # CI: read existing reports only
 *   node tools/test-counts.cjs --self-test        # exercise gate rules without running tests or reading docs
 *
 * The self-test entry point is used by test/test-counts-docs.test.cjs; CI does not pass this option.
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

/** Run a command and return stdout; preserve the real exit code rather than throwing on failure. */
function run(cmd, args) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout };
  } catch (error) {
    // execFileSync throws when a suite fails, but stdout still contains its complete summary; retain it for reporting.
    return { ok: false, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
  }
}

/**
 * Execute the underlying command directly without going through npm.
 *
 * Avoid `npm run` for two reasons: restricted environments may not expose output from execFileSync('npm.cmd'),
 * and npm prefixes can make summary parsing fragile. Read the actual test:core script from package.json and
 * split it before execution so the reported count matches the commands CI actually ran.
 */
function readScript(name) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const script = pkg.scripts?.[name];
  if (!script) throw new Error(`package.json 里没有 script: ${name}`);
  return script;
}

/**
 * Split and execute a package script.
 *
 * The test:core script has the form `node x.cjs && node --test a b c`. Split at `&&` and execute both parts
 * separately so each summary can be counted. This preserves the combined total of the logic assertions plus
 * Node's test runner count; combining the commands would lose the first count.
 */
function runScript(name) {
  const script = readScript(name);
  const steps = script.split('&&').map((s) => s.trim()).filter(Boolean);
  const results = [];
  for (const step of steps) {
    // Split on whitespace only; these test commands contain no arguments with embedded spaces.
    const parts = step.split(/\s+/);
    const cmd = parts[0] === 'node' ? process.execPath : parts[0];
    const args = parts.slice(1);
    try {
      const stdout = execFileSync(cmd, args, {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      results.push({ ok: true, stdout });
    } catch (error) {
      results.push({
        ok: false,
        stdout: `${String(error.stdout || '')}\n${String(error.stderr || '')}`,
      });
    }
  }
  return results;
}

/** Parse tests, pass, and fail counts from `node --test` output. */
function parseNodeTest(stdout) {
  const pick = (label) => {
    const match = new RegExp(`ℹ\\s*${label}\\s+(\\d+)`).exec(stdout);
    return match ? Number(match[1]) : null;
  };
  return { tests: pick('tests'), pass: pick('pass'), fail: pick('fail') };
}

/**
 * Measure the test suites once and derive the acceptance result.
 *
 * The default report and `--check-docs` must share the same measurement so the documentation gate and CI gate
 * cannot compare values from two different test executions.
 */
function readTestReports(reportDir) {
  const dir = path.resolve(ROOT, reportDir);
  const readLog = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  const readExit = (name) => {
    const raw = fs.readFileSync(path.join(dir, name), 'utf8').trim();
    if (!/^\d+$/.test(raw)) throw new Error(`测试报告退出码无效：${name}`);
    return Number(raw);
  };
  const coreOutput = readLog('core.log');
  const futureOutput = readLog('future.log');
  const logicMatch = /(\d+)\s+passed,\s+(\d+)\s+failed,\s+(\d+)\s+total/.exec(coreOutput);
  const logic = logicMatch
    ? { tests: Number(logicMatch[3]), pass: Number(logicMatch[1]), fail: Number(logicMatch[2]) }
    : { tests: null, pass: null, fail: null };
  const node = parseNodeTest(coreOutput);
  const future = parseNodeTest(futureOutput);
  const coreExit = readExit('core.exit');
  const futureExit = readExit('future.exit');
  const coreScript = readScript('test:core');
  const futureScript = readScript('test:future');
  const listed = new Set([
    ...[...coreScript.matchAll(/test\/[\w-]+\.test\.cjs/g)].map((m) => m[0]),
    ...[...futureScript.matchAll(/test\/[\w-]+\.test\.cjs/g)].map((m) => m[0]),
  ]);
  const onDisk = fs.readdirSync(path.join(ROOT, 'test'))
    .filter((name) => name.endsWith('.test.cjs'))
    .map((name) => `test/${name}`);
  const missing = onDisk.filter((f) => !listed.has(f));
  const phantom = [...listed].filter((f) => !onDisk.includes(f));
  const fileCounts = {
    inScripts: listed.size, onDisk: onDisk.length,
    consistent: missing.length === 0 && phantom.length === 0, missing, phantom,
  };
  const failures = [];
  if (coreExit !== 0) failures.push(`核心测试退出码为 ${coreExit}`);
  if (!logicMatch) failures.push('无法从 core.log 解析逻辑测试输出');
  if (node.tests === null) failures.push('无法从 core.log 解析 Node 测试输出');
  if (logic.fail) failures.push(`逻辑测试失败 ${logic.fail} 项`);
  if (node.fail) failures.push(`核心 Node 测试失败 ${node.fail} 项`);
  if (!fileCounts.consistent) failures.push('测试文件清单与 package.json 不一致');
  // Future-suite failures are recorded but do not fail the core gate, matching workflow continue-on-error.
  return {
    generatedAt: new Date().toISOString(), logic, node,
    coreTotal: (logic.tests ?? 0) + (node.tests ?? 0), future, fileCounts,
    exitCodes: { logic: logic.fail === 0 ? 0 : 1, core: coreExit, future: futureExit },
    ok: failures.length === 0, failures,
    note: '由单次测试执行报告计算；future 为非阻断诊断套件。',
  };
}

function measure() {
  // 1) Logic suite: its script reports its own assertion total.
  const logicRun = run(process.execPath, ['test/logic.test.cjs']);
  const logicMatch = /(\d+)\s+passed,\s+(\d+)\s+failed,\s+(\d+)\s+total/.exec(logicRun.stdout);
  const logic = logicMatch
    ? { tests: Number(logicMatch[3]), pass: Number(logicMatch[1]), fail: Number(logicMatch[2]) }
    : { tests: null, pass: null, fail: null };

  // 2) Core Node test suite.
  const coreResults = runScript('test:core');
  const node = parseNodeTest(coreResults.map((r) => r.stdout).join('\n'));

  // 3) Future feature suite.
  const futureResults = runScript('test:future');
  const future = parseNodeTest(futureResults.map((r) => r.stdout).join('\n'));

  const coreTotal = (logic.tests ?? 0) + (node.tests ?? 0);

/**
 * Verify that the number of test files agrees across the package script and the tracked test directory.
 *
 * Independent review found that the previous gate checked only test-case totals. Documentation still disagreed
 * on the number of files even though the total count was correct. Count files from package.json and disk
 * independently and require the values to match.
 */
  const coreScript = readScript('test:core');
  const futureScript = readScript('test:future');
  const listed = new Set([
    ...[...coreScript.matchAll(/test\/[\w-]+\.test\.cjs/g)].map((m) => m[0]),
    ...[...futureScript.matchAll(/test\/[\w-]+\.test\.cjs/g)].map((m) => m[0]),
  ]);
  const onDisk = fs.readdirSync(path.join(ROOT, 'test'))
    .filter((name) => name.endsWith('.test.cjs'))
    .map((name) => `test/${name}`);
  const missing = onDisk.filter((f) => !listed.has(f));
  const phantom = [...listed].filter((f) => !onDisk.includes(f));
  const fileCounts = {
    inScripts: listed.size,
    onDisk: onDisk.length,
    consistent: missing.length === 0 && phantom.length === 0,
    missing,
    phantom,
  };

/**
 * Fail the process with a nonzero exit code when any blocking test or documentation check fails.
 *
 * The earlier version always exited successfully, even when tests failed, so it could not serve as a CI gate.
 * Reporting and acceptance must be separate checks; this command is responsible for both.
 */
  const failures = [];
  if (logic.fail) failures.push(`逻辑测试失败 ${logic.fail} 项`);
  if (node.fail) failures.push(`核心 Node 测试失败 ${node.fail} 项`);
  if (future.fail) failures.push(`future 测试失败 ${future.fail} 项`);
  if (!logicMatch) failures.push('无法解析逻辑测试输出');
  if (node.tests === null) failures.push('无法解析核心测试输出');
  if (!fileCounts.consistent) {
    failures.push(`测试文件清单不一致：脚本 ${listed.size} 个，磁盘 ${onDisk.length} 个`
      + (missing.length ? `；磁盘多出 ${missing.join('、')}` : '')
      + (phantom.length ? `；脚本引用了不存在的 ${phantom.join('、')}` : ''));
  }

  return {
    generatedAt: new Date().toISOString(),
    logic,
    node,
    coreTotal,
    future,
    fileCounts,
    exitCodes: {
      logic: logicRun.ok ? 0 : 1,
      core: coreResults.every((r) => r.ok) ? 0 : 1,
      future: futureResults.every((r) => r.ok) ? 0 : 1,
    },
    ok: failures.length === 0,
    failures,
    note: 'coreTotal = logic.tests + node.tests。任何文档里的核心测试数与文件数都必须等于这里的结果。',
  };
}

/**
 * Render the summary text.
 *
 * Keep this helper shared so the default mode and the summary emitted before `--check-docs` are byte-for-byte
 * identical. CI logs and documentation depend on a stable output shape across modes.
 */
function formatSummary(result) {
  return [
    `取数时刻：${result.generatedAt}`,
    '',
    `逻辑测试（test/logic.test.cjs）  ${result.logic.tests} 项  通过 ${result.logic.pass}  失败 ${result.logic.fail}`,
    `Node 测试（node --test）         ${result.node.tests} 项  通过 ${result.node.pass}  失败 ${result.node.fail}`,
    '─────────────────────────────────────────────',
    `npm run test:core 合计           ${result.coreTotal} 项`,
    `npm run test:future              ${result.future.tests} 项  通过 ${result.future.pass}  失败 ${result.future.fail}`,
    '',
    `测试文件：脚本引用 ${result.fileCounts.inScripts} 个 / 磁盘 ${result.fileCounts.onDisk} 个`
      + (result.fileCounts.consistent ? '  ✅ 一致' : '  ❌ 不一致'),
    '',
    result.ok ? '✅ 全部通过，口径自洽' : `❌ 存在问题：\n  - ${result.failures.join('\n  - ')}`,
    '',
  ].join('\n');
}

/* ---------------------- Documentation consistency gate ---------------------- */

/**
 * Documentation should point readers to the script for current test counts rather than hard-code totals.
 *
 * Updating three separate totals is fragile: the previous manually copied number drifted as tests grew and
 * omitted an entire suite. A pointer delegates correctness to the script.
 *
 * The positive rule therefore rejects manually copied test totals instead of comparing them with the current
 * measurement. A stale number that happens to be correct today would otherwise create a false green signal.
 */
const POINTER = 'node tools/test-counts.cjs';

/**
 * Reject a numeric count only when the line is discussing test execution or test coverage.
 *
 * Context is necessary because ARCHITECTURE.md also contains unrelated counts, such as completeness checks.
 * Rejecting every "number + item" pattern would flag ordinary documentation and encourage future exceptions,
 * gradually making the gate ineffective.
 */
const TEST_CONTEXT = /测试|用例|断言|退出码|故障注入|npm run|--test|\btests?\b/i;

/**
 * Common forms of manually copied test totals.
 *
 * Generic counts such as "N items" or "N files" require test-related context to avoid matching unrelated metrics.
 * Labels that explicitly identify a test suite are unambiguous and do not need surrounding context; otherwise
 * splitting one total into two labeled values could bypass the gate.
 */
const COUNT_FORMS = [
  { form: '项', re: /(\d+)\s*项/g, requireContext: true },
  { form: '个文件', re: /(\d+)\s*个文件/g, requireContext: true },
  { form: '个测试', re: /(\d+)\s*个测试/g, requireContext: true },
  { form: '个用例', re: /(\d+)\s*个用例/g, requireContext: true },
  { form: '逻辑数', re: /逻辑\s*(\d+)/g, requireContext: false },
  { form: 'Node 数', re: /Node\s+(\d+)/g, requireContext: false },
];

/**
 * Scan documentation text and return suspected manually copied test totals with their line numbers.
 *
 * A code block is exempt only when both conditions hold: its contents resemble this script's own output and
 * the block or one of the three preceding lines includes a YYYY-MM-DD date. Such a block is a dated snapshot
 * of an actual measurement and must remain historical evidence rather than being rewritten as tests grow.
 * Without both conditions, process the block as ordinary documentation.
 * The remaining bypass would require deliberately forging script output and adding a date, which is visible in review.
 */
function findHandCopiedCounts(text) {
  const hits = [];
  const lines = String(text).split('\n');
  const OUTPUT_SHAPE = /npm run test:core 合计|逻辑测试（|测试文件：/;
  let fenceStart = -1;
  let fenceBody = [];
  const flushFence = () => {
    if (fenceStart < 0) return;
    const body = fenceBody.join('\n');
    const hasCount = /(\d+)\s*(?:项|个文件|个测试|个用例)|逻辑\s*\d+|Node\s+\d+/.test(body);
    if (hasCount) {
      const context = lines.slice(Math.max(0, fenceStart - 3), fenceStart + fenceBody.length + 1).join('\n');
      const dated = /\d{4}-\d{2}-\d{2}/.test(context);
      if (!(OUTPUT_SHAPE.test(body) && dated)) {
        hits.push({
          line: fenceStart + 2,
          form: '代码块内的测试数不是脚本输出快照',
          raw: '代码块内的测试数',
          value: null,
        });
      }
    }
    fenceStart = -1;
    fenceBody = [];
  };
  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      if (fenceStart >= 0) flushFence();
      else fenceStart = index;
      return;
    }
    if (fenceStart >= 0) {
      fenceBody.push(line);
      return;
    }
    const inTestContext = TEST_CONTEXT.test(line);
    for (const { form, re, requireContext } of COUNT_FORMS) {
      if (requireContext && !inTestContext) continue;
      re.lastIndex = 0;
      let match;
      while ((match = re.exec(line)) !== null) {
        hits.push({ line: index + 1, form, raw: match[0].trim(), value: Number(match[1]) });
      }
    }
  });
  return hits;
}

/**
 * Require ARCHITECTURE.md subsection numbering to increase monotonically and remain unique in reading order.
 *
 * A previous documentation edit inserted a multimodal-material section without renumbering later headings,
 * producing an out-of-order sequence that was difficult to notice by eye. Two-level headings (`### 1.x`) can
 * be checked deterministically: each number must increase by exactly one and appear once.
 *
 * Constrain only the `1.1` through `1.n` level. A deeper heading such as `### 1.3.1` supplements its parent
 * and may follow it without participating in the main sequence. Report each heading at most once to avoid noise.
 */
const SECTION_HEADING = /^###\s+(\d+(?:\.\d+)+)(?=\s|$)/;

function checkSectionNumbering(text) {
  const violations = [];
  const seen = new Map();
  let lastMinor = null;
  String(text).split('\n').forEach((line, index) => {
    const match = SECTION_HEADING.exec(line);
    if (!match) return;
    const parts = match[1].split('.').map(Number);
    if (parts.length !== 2 || parts[0] !== 1) return; // only constrain the two-level subsections of chapter 1
    const key = `${parts[0]}.${parts[1]}`;
    const previous = seen.get(key);
    if (previous) {
      violations.push({
        line: index + 1,
        num: match[1],
        reason: `小节 ${key} 已经在第 ${previous} 行出现过，编号必须唯一`,
      });
      return;
    }
    if (lastMinor === null) {
      // Treat the first subsection as the baseline; different documents do not all start at 1.1.
      seen.set(key, index + 1);
      lastMinor = parts[1];
      return;
    }
    if (parts[1] <= lastMinor) {
      violations.push({
        line: index + 1,
        num: match[1],
        reason: `编号回退：${key} 出现在 1.${lastMinor} 之后，应按阅读顺序递增`,
      });
      seen.set(key, index + 1);
      lastMinor = parts[1];
      return;
    }
    if (parts[1] !== lastMinor + 1) {
      violations.push({
        line: index + 1,
        num: match[1],
        reason: `编号跳号：1.${lastMinor} 之后应为 1.${lastMinor + 1}，实际是 ${key}`,
      });
    }
    seen.set(key, index + 1);
    lastMinor = parts[1];
  });
  return violations;
}

/**
 * Documents covered by the gate: the three specifications and all current-state documents under docs/.
 * Stage-prefixed records (g0, g1, g2, and so on) are maintained status documents and must not hard-code totals.
 *
 * Historical acceptance logs (such as acceptance-log.md and p2 records) are explicitly excluded because they are
 * dated snapshots of facts at the time. Updating them as tests grow would rewrite history.
 *
 * The allowlist was broadened from g0-only to all stage prefixes because delivery records also contain test totals;
 * guarding only g0 would leave newly written status files as the next source of drift.
 */
function resolveDocFiles(root) {
  const fixed = ['README.md', 'ARCHITECTURE.md', 'ACCEPTANCE.md']
    .filter((name) => fs.existsSync(path.join(root, name)));
  const docsDir = path.join(root, 'docs');
  // Stage-prefix allowlist: g0/g1/g2 are current-state documents; p1/p2/q0/q3/s6 identify historical records.
  const current = fs.existsSync(docsDir)
    ? fs.readdirSync(docsDir)
      .filter((name) => /^g\d+-.*\.md$/i.test(name))
      .map((name) => `docs/${name}`)
    : [];
  return [...fixed, ...current];
}

/** Canonical wording for measured counts, reused in violations so readers know where to find the source of truth. */
function formatRealCounts(counts) {
  return `核心 ${counts.coreTotal} 项（逻辑 ${counts.logic} + Node ${counts.node}）、`
    + `future ${counts.future} 项、测试文件 ${counts.files} 个`;
}

/**
 * Run the documentation gate and return all violations; an empty array means the gate passed.
 *
 * Two violation classes are checked:
 * 1. A document contains a manually copied test total, even when the number currently matches the measurement.
 *    A coincidentally correct value can become the next stale number.
 * 2. A document omits the pointer to the authoritative count source, forcing readers to trust a number in prose.
 */
function checkDocs(counts, { root = ROOT } = {}) {
  const files = resolveDocFiles(root);
  const violations = [];
  const report = [];
  for (const file of files) {
    const abs = path.join(root, file);
    const text = fs.readFileSync(abs, 'utf8');
    const hits = findHandCopiedCounts(text);
    for (const hit of hits) {
      const matches = [counts.logic, counts.node, counts.coreTotal, counts.future, counts.files]
        .includes(hit.value);
      violations.push({
        kind: 'hand-copied-count',
        file,
        line: hit.line,
        value: hit.raw,
        message: `${file}:${hit.line} 手抄测试数「${hit.raw}」——真实值：${formatRealCounts(counts)}`
          + (matches ? '（数值目前对得上，但仍属手抄，会随测试增长漂移）' : '（与实测不一致）'),
      });
    }
    if (!text.includes(POINTER)) {
      violations.push({
        kind: 'pointer-missing',
        file,
        line: null,
        value: null,
        message: `${file} 没写取数指针「${POINTER}」——读者只能相信文档里的数字`,
      });
    }
    if (file === 'ARCHITECTURE.md') {
      for (const bad of checkSectionNumbering(text)) {
        violations.push({
          kind: 'section-number',
          file,
          line: bad.line,
          value: bad.num,
          message: `${file}:${bad.line} 子节编号 ${bad.num} 不合规——${bad.reason}`,
        });
      }
    }
    report.push({ file, line: hits.length });
  }
  return { files, violations, report };
}

/* ---------------------- Gate self-test fixtures ---------------------- */

/**
 * Keep positive and negative examples for the gate. Without both, the checker cannot prove it recognizes the
 * intended cases. The empty-catch gate previously missed several swallowed exceptions because it matched only
 * one syntactic form, while CI still appeared green.
 */
const DOC_SAMPLES = [
  { why: '手抄总数（旧值）', text: '`npm run test:core` 2026-12-08 实测 **831 项**', expect: 1 },
  { why: '手抄总数（当下正确值也拦）', text: 'npm run test:core 合计 940 项。以 node tools/test-counts.cjs 为准', expect: 1 },
  { why: '原句形态：逻辑 + Node 拆分', text: '核心（逻辑 53 + Node 778）', expect: 2 },
  { why: '文件数个数的旧写法', text: '48 个文件求和，见 test 目录', expect: 1 },
  { why: '指针写法不拦', text: '`npm run test:core` 的项数以 `node tools/test-counts.cjs` 为准', expect: 0 },
  { why: '与测试无关的计数不拦', text: '| ai | `ai/visual-completeness.js` | 7 项完整性检查 | ✅ |', expect: 0 },
  { why: '历史叙述里的裸数字不拦（无「项」后缀）', text: '先前写过 209 / 333 / 343 三个互相矛盾的总数', expect: 0 },
  { why: '覆盖文件路径不拦', text: '| 契约 | `test/contracts.test.cjs` | 时间单位、schema 版本 |', expect: 0 },
  {
    why: '带日期的脚本输出快照放行（历史证据不该被改写）',
    text: '2026-12-08T06:38:48Z：\n```\nnpm run test:core 合计  940 项\n```',
    expect: 0,
  },
  {
    why: '代码块里的测试数若不像脚本输出，仍拦',
    text: '```\n我们一共跑了 940 项\n```',
    expect: 1,
  },
  {
    why: '脚本输出形状但没有日期，也拦（读者无法知道是什么时候的快照）',
    text: '```\nnpm run test:core 合计  940 项\n```',
    expect: 1,
  },
];

const HEADING_SAMPLES = [
  { why: '严格递增通过', text: '## 1. x\n### 1.1 a\n### 1.2 b\n### 1.3 c\n', expect: 0 },
  { why: '三级子节跟在父节后不算违规', text: '### 1.1 a\n### 1.2 b\n### 1.2.1 b1\n### 1.3 c\n', expect: 0 },
  { why: '跳号 + 回退各算一处（真实缺陷就是这两处）', text: '### 1.1 a\n### 1.4 d\n### 1.3 c\n', expect: 2 },
  { why: '跳号 + 重复父编号各算一处', text: '### 1.1 a\n### 1.3 c\n### 1.4 d\n### 1.3 c2\n', expect: 2 },
  { why: '跳号', text: '### 1.1 a\n### 1.3 c\n', expect: 1 },
];

function runDocsSelfTest({ quiet = false } = {}) {
  let failed = 0;
  for (const sample of DOC_SAMPLES) {
    const hits = findHandCopiedCounts(sample.text).length;
    if (hits !== sample.expect) {
      failed += 1;
      console.error(`❌ 门禁自测失败：${sample.why}\n   样本：${JSON.stringify(sample.text)}\n   期望 ${sample.expect} 处，实际 ${hits} 处`);
    }
  }
  for (const sample of HEADING_SAMPLES) {
    const hits = checkSectionNumbering(sample.text).length;
    if (hits !== sample.expect) {
      failed += 1;
      console.error(`❌ 编号自测失败：${sample.why}\n   样本：${JSON.stringify(sample.text)}\n   期望 ${sample.expect} 处，实际 ${hits} 处`);
    }
  }
  if (failed) {
    console.error(`文档门禁自测未通过：${failed} 项`);
    return false;
  }
  if (!quiet) {
    console.log(`✅ 文档门禁自测通过（${DOC_SAMPLES.length + HEADING_SAMPLES.length} 项样本）`);
  }
  return true;
}

/* ────────────────────────── CLI ────────────────────────── */

function readFlag(argv, name) {
  const index = argv.indexOf(name);
  if (index < 0) return null;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : null;
}

/** Test-only: skip measurement and provide four counts directly. CI does not pass these arguments. */
function readCountsOverride(argv) {
  const raw = readFlag(argv, '--counts');
  if (!raw) return null;
  const parts = raw.split(',').map((v) => Number(v.trim()));
  if (parts.length !== 4 || parts.some((v) => !Number.isFinite(v))) {
    throw new Error('--counts 需要四段：逻辑,Node,future,文件数');
  }
  const [logic, node, future, files] = parts;
  return {
    logic, node, coreTotal: logic + node, future, files,
    ok: true,
    failures: [],
  };
}

function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');

  if (argv.includes('--self-test')) {
    process.exitCode = runDocsSelfTest() ? 0 : 1;
    return;
  }

  const checkDocsMode = argv.includes('--check-docs');
  const reportDir = readFlag(argv, '--report-dir');
  if (!checkDocsMode) {
    // Preserve the historical default path exactly, including the order of printed fields.
    const result = reportDir ? readTestReports(reportDir) : measure();
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exitCode = result.ok ? 0 : 1;
      return;
    }
    process.stdout.write(formatSummary(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  // Validate the gate's own rules before using them to judge repository documentation.
  if (!runDocsSelfTest()) {
    process.exitCode = 1;
    return;
  }

  let counts;
  let overridden = null;
  try {
    overridden = readCountsOverride(argv);
    counts = overridden ?? (reportDir ? readTestReports(reportDir) : measure());
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const docsRoot = readFlag(argv, '--docs-root') ?? ROOT;
  const docs = checkDocs(
    {
      logic: counts.logic?.tests ?? counts.logic,
      node: counts.node?.tests ?? counts.node,
      coreTotal: counts.coreTotal,
      future: counts.future?.tests ?? counts.future,
      files: counts.fileCounts?.onDisk ?? counts.files,
    },
    { root: docsRoot },
  );

  const ok = (counts.ok ?? true) && docs.violations.length === 0;

  if (asJson) {
    process.stdout.write(`${JSON.stringify({
      ...counts,
      docs: { files: docs.files, violations: docs.violations },
      ok,
    }, null, 2)}\n`);
    process.exitCode = ok ? 0 : 1;
    return;
  }

  const lines = [];
  // Print the summary only after real measurement; the self-test path has no generatedAt timestamp.
  if (!overridden) lines.push(formatSummary(counts).replace(/\n$/, ''));
  lines.push('');
  lines.push('文档口径门禁（--check-docs）');
  lines.push('  规则：文档只写"以 ' + POINTER + ' 为准"，不写具体测试数；');
  lines.push('        出现「N 项」「N 个文件」「逻辑 N」「Node N」即视为手抄。');
  lines.push('        ARCHITECTURE.md 的 1.x 子节编号必须按阅读顺序单调递增、不重复。');
  lines.push(`  扫描：${docs.files.join('、') || '（没有找到任何文档）'}`);
  lines.push('');
  const byFile = new Map(docs.files.map((file) => [file, []]));
  for (const violation of docs.violations) {
    if (!byFile.has(violation.file)) byFile.set(violation.file, []);
    byFile.get(violation.file).push(violation);
  }
  for (const [file, list] of byFile) {
    if (list.length === 0) {
      lines.push(`  ✅ ${file}`);
      continue;
    }
    lines.push(`  ❌ ${file}：${list.length} 处`);
    for (const violation of list) lines.push(`       ${violation.message}`);
  }
  lines.push('');
  lines.push(ok
    ? '✅ 文档口径与实测一致（无手抄测试数，编号单调）'
    : `❌ 文档口径门禁未通过：${docs.violations.length} 处文档问题`
      + (counts.ok === false ? ` + ${counts.failures.length} 处取数问题` : ''));
  lines.push('');
  process.stdout.write(lines.join('\n'));
  process.exitCode = ok ? 0 : 1;
}

if (require.main === module) main();

module.exports = {
  parseNodeTest,
  formatSummary,
  readTestReports,
  findHandCopiedCounts,
  checkSectionNumbering,
  resolveDocFiles,
  checkDocs,
};
