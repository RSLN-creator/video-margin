'use strict';

/**
 * 测试计数与文档口径门禁。
 *
 * 这个模块是什么：`npm run test:core` / `test:future` 的**唯一取数口径**，
 * 外加一道文档门禁。默认模式只取数并打印；`--check-docs` 在同一份实测值之上
 * 再校验文档，把"文档里写的测试数"和"ARCHITECTURE 的子节编号"也变成可机检的契约。
 *
 * 关键数据流：
 *   package.json 的 script → 按 `&&` 拆成 `node test/logic.test.cjs` 与
 *   `node --test …` 两段分别执行 → 各自的统计行 → coreTotal = logic + node
 *   → 打印 / `--json`；`--check-docs` 再把文档文本读进来 → 违规列表 → 退出码。
 *
 * 不可违反的约束：
 *   1. 不带参数时输出**逐字符**是既有格式：CI 与三份文档都按这个形状读它。
 *   2. 取数只认 `package.json` 里的真实 script，脚本内不另存一份命令清单。
 *   3. 测试失败就是失败：取数脚本同时是门禁，不能只报数不报错。
 *   4. 文档里不写死测试数。真实教训见下：手抄过一次，三份文档同时少算一整段。
 *
 * 为什么需要它（这是一次真实教训）：
 *   我最初用 `npm run test:core | Select-String "ℹ tests"` 手抄数字，
 *   但那条命令只拿得到 `node --test` 的汇总，**拿不到前面
 *   `node test/logic.test.cjs` 的 53 条**（那是脚本内部断言，格式不同）。
 *   于是文档里长期少算 53，还被复制到三份文件里。
 *   独立盲评把这个错误抓了出来。
 *
 *   结论：报告里的数字不能靠手抄。这个脚本就是唯一的取数口径。
 *   光有脚本还不够——文档里的手抄值不会自己消失，所以补了 `--check-docs`
 *   把它变成 CI 门禁（见 issue #4）。
 *
 * 用法：
 *   node tools/test-counts.cjs                    # 打印汇总（输出与引入门禁前一致）
 *   node tools/test-counts.cjs --json             # 机器可读
 *   node tools/test-counts.cjs --check-docs       # 实测 + 文档口径门禁
 *   node tools/test-counts.cjs --check-docs --json
 *   node tools/test-counts.cjs --report-dir <dir> --check-docs  # CI：只读取已有报告，不执行测试
 *   node tools/test-counts.cjs --self-test        # 只跑门禁规则的正反样本，不实测、不读文档
 *
 * 自测入口（CI 不传，仅供 test/test-counts-docs.test.cjs 断言退出码）：
 *   node tools/test-counts.cjs --check-docs --docs-root <dir> --counts <logic,node,future,files>
 */

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

/** 跑一条命令并返回 stdout；失败也不抛，让调用方看到真实退出码。 */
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
    // 测试失败时 execFileSync 抛错，但 stdout 里仍有完整统计，必须取出来
    return { ok: false, stdout: String(error.stdout || ''), stderr: String(error.stderr || '') };
  }
}

/**
 * 直接跑底层命令，不经过 npm。
 *
 * 为什么绕开 npm run：一是在受限环境里 execFileSync 调 npm.cmd 常常拿不到输出，
 * 二是 `npm run` 会把统计行混进自己的 log 前缀里，解析更脆。
 * 这里从 package.json 读出 test:core 的真实命令再拆开执行，
 * 保证"统计的就是 CI 跑的那条"。
 */
function readScript(name) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const script = pkg.scripts?.[name];
  if (!script) throw new Error(`package.json 里没有 script: ${name}`);
  return script;
}

/**
 * 拆分并执行 script。
 *
 * test:core 的形状是 `node x.cjs && node --test a b c`：
 * 用 `&&` 切成两段分别跑，各自取数——
 * 这正是"逻辑 53 + Node N"这个口径的来源，不能合并成一次跑。
 */
function runScript(name) {
  const script = readScript(name);
  const steps = script.split('&&').map((s) => s.trim()).filter(Boolean);
  const results = [];
  for (const step of steps) {
    // 只按空白切：这些命令没有带空格的参数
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

/** 从 `node --test` 输出里取 tests/pass/fail。 */
function parseNodeTest(stdout) {
  const pick = (label) => {
    const match = new RegExp(`ℹ\\s*${label}\\s+(\\d+)`).exec(stdout);
    return match ? Number(match[1]) : null;
  };
  return { tests: pick('tests'), pass: pick('pass'), fail: pick('fail') };
}

/**
 * 跑一次完整取数并给出判定。
 *
 * 默认模式与 `--check-docs` 共用同一次测量，避免"文档门禁校验的数字"
 * 与"CI 门槛校验的数字"来自两次不同的执行。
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
  // Future 失败仅记录，不提升为核心门禁失败；与 workflow continue-on-error 一致。
  return {
    generatedAt: new Date().toISOString(), logic, node,
    coreTotal: (logic.tests ?? 0) + (node.tests ?? 0), future, fileCounts,
    exitCodes: { logic: logic.fail === 0 ? 0 : 1, core: coreExit, future: futureExit },
    ok: failures.length === 0, failures,
    note: '由单次测试执行报告计算；future 为非阻断诊断套件。',
  };
}

function measure() {
  // 1) 逻辑测试：脚本自己打印 "53 passed, 0 failed, 53 total"
  const logicRun = run(process.execPath, ['test/logic.test.cjs']);
  const logicMatch = /(\d+)\s+passed,\s+(\d+)\s+failed,\s+(\d+)\s+total/.exec(logicRun.stdout);
  const logic = logicMatch
    ? { tests: Number(logicMatch[3]), pass: Number(logicMatch[1]), fail: Number(logicMatch[2]) }
    : { tests: null, pass: null, fail: null };

  // 2) 核心 Node 测试
  const coreResults = runScript('test:core');
  const node = parseNodeTest(coreResults.map((r) => r.stdout).join('\n'));

  // 3) future 测试
  const futureResults = runScript('test:future');
  const future = parseNodeTest(futureResults.map((r) => r.stdout).join('\n'));

  const coreTotal = (logic.tests ?? 0) + (node.tests ?? 0);

  /**
   * 文件数一致性校验。
   *
   * 为什么必须做（第二轮盲评指出）：上一版只报测试项数，
   * 于是三份文档里的**文件数**各不相同（45 / 48 / 真实 50）却没人发现。
   * 收住了"总数会错"，没收住"文件数会错"。
   * 现在从 package.json 与磁盘两处各自数一遍，必须相等。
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
   * 失败即非零退出。
   *
   * 为什么必须（第二轮盲评指出）：上一版无论测试是否失败都返回 0，
   * 于是它无法作为 CI 门禁——"取数脚本"与"验收集"是两件事，不能只做前者。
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
 * 汇总文本。
 *
 * 抽成函数是为了让默认模式与 `--check-docs` 前置的汇总**逐字符一致**：
 * CI 日志与文档里引用的输出形状不能因为多了个模式就变。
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

/* ────────────────────── 文档口径门禁 ────────────────────── */

/**
 * 文档不再写具体测试数，只写"以脚本为准"。
 *
 * 为什么不选"把数字改对"：三份文档里的旧值不是抄错一次，
 * 是同一个手抄值随测试增长持续漂移（logic 组一整段被漏掉过）。
 * 只要允许写数字，就永远需要有人记得同步；改成指针后正确性由脚本负责。
 * 因此 `--check-docs` 的正向规则是"不许出现手抄的测试数"，
 * 而不是"出现了就跟实测值比大小"——后者在数字碰巧还对时会给假绿灯。
 */
const POINTER = 'node tools/test-counts.cjs';

/**
 * 只有"在讲测试"的行才拦截数字。
 *
 * 为什么需要语境判断：`ARCHITECTURE.md` 里还有「7 项完整性检查」这种
 * 与测试无关的计数，按 `数字 + 项` 一律拦截会把正常文档判成违规，
 * 而一旦出现误报，下一个人就会给门禁加豁免，门禁也就废了。
 */
const TEST_CONTEXT = /测试|用例|断言|退出码|故障注入|npm run|--test|\btests?\b/i;

/**
 * 手抄测试数的几种形态。
 *
 * 「N 项」「N 个文件」是仓库里实际出现过的写法，也最容易混进无关计数，
 * 所以要求同一行出现测试语境才拦。
 * 「逻辑 N」「Node N」本身就只可能指测试数（这次漂移的原句就是
 * `逻辑 53 + Node 778`），不要求语境——否则把数字拆成两段就能绕过。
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
 * 扫描一段文档文本，返回其中所有疑似手抄的测试数（带行号）。
 *
 * 代码块豁免要同时满足两个条件：块内文本形如**脚本自己的输出**（含
 * `npm run test:core 合计` / `逻辑测试（` / `测试文件：` 之一），且块内或块前
 * 三行有 `YYYY-MM-DD` 日期。满足时它是"某次实测的原始快照"，属历史证据，
 * 不该随测试增长被改写；不满足就当普通正文处理。
 * 这样暴露面只剩"伪造一段脚本输出并标日期"，那是刻意行为，评审时看得见。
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
 * ARCHITECTURE.md 的 1.x 子节编号必须按阅读顺序单调递增、不重复。
 *
 * 为什么由脚本管：插入「多模态素材层」时没人重排编号，于是出现了
 * `1.4 → 1.3 → 1.3.1 → 1.4` 这种顺序。这类错误靠人读很难发现，
 * 靠正则可判定：两级编号（`### 1.x`）必须严格 +1 递增且各出现一次。
 *
 * 只约束 `1.1`～`1.n` 这一层：`### 1.3.1` 这类三级子节是它父节的补充说明，
 * 允许跟在父节之后；把三级也算进递增序列会误报。
 * 每个标题最多报一条，避免同一处问题刷出两行噪声。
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
    if (parts.length !== 2 || parts[0] !== 1) return; // 只约束第 1 章的两级子节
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
      // 第一处子节只作基准，不假设必须从 1.1 开始（其他文档结构不同）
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
 * 需要守门的文档：三份规范 + `docs/` 下所有**当前状态类**文档
 * （`g0-*` 基线、`g1-*` 交付记录等，带阶段前缀的都不该给自己抄数字）。
 *
 * 为什么从"只认 g0-"放宽到"认阶段前缀"：交付记录同样会写测试数，
 * 只守 g0 等于让新写的记录立刻成为下一个漂移源。历史验收日志
 * （`acceptance-log.md`、`p2-*.md` 等）明确排除——它们是当时的事实快照，
 * 不随测试增长改写，改它们反而是篡改历史。
 */
function resolveDocFiles(root) {
  const fixed = ['README.md', 'ARCHITECTURE.md', 'ACCEPTANCE.md']
    .filter((name) => fs.existsSync(path.join(root, name)));
  const docsDir = path.join(root, 'docs');
  // 阶段前缀白名单：g0/g1/g2… 是"当前状态"类，p1/p2/q0/q3/s6 是历史阶段记录。
  const current = fs.existsSync(docsDir)
    ? fs.readdirSync(docsDir)
      .filter((name) => /^g\d+-.*\.md$/i.test(name))
      .map((name) => `docs/${name}`)
    : [];
  return [...fixed, ...current];
}

/** 实测值的统一说法，违规消息里直接引用它，读者不用自己去翻汇总。 */
function formatRealCounts(counts) {
  return `核心 ${counts.coreTotal} 项（逻辑 ${counts.logic} + Node ${counts.node}）、`
    + `future ${counts.future} 项、测试文件 ${counts.files} 个`;
}

/**
 * 执行门禁，返回违规列表（空数组即通过）。
 *
 * 两类违规：
 *   1. 文档里出现手抄测试数——不管数值是否等于实测值都算违规，
 *      因为"碰巧对的数字"就是下一份漂移文档的起点；
 *   2. 文档里找不到取数指针——读者会被迫相信本文件里的数字。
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

/* ────────────────────── 门禁自测样本 ────────────────────── */

/**
 * 为什么带自测：没有正反样本的检查规则无法证明它有效——
 * 空 catch 闸门就曾因为只匹配一种形态，让四处吞异常在 CI 绿的情况下存在。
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

/** 自测用：跳过真实测量，直接给定四个计数。CI 不传这两个参数。 */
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
    // 默认路径：与引入门禁前完全一致，连打印顺序都不改。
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

  // 门禁先自证规则有效，再去评判别人。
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
  // 只有真实测量过才打印汇总；自测路径没有 generatedAt 可读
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
