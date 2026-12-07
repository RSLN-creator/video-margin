'use strict';

/**
 * 测试计数：可复现的取数脚本。
 *
 * 为什么需要它（这是一次真实教训）：
 *   我最初用 `npm run test:core | Select-String "ℹ tests"` 手抄数字，
 *   但那条命令只拿得到 `node --test` 的汇总，**拿不到前面
 *   `node test/logic.test.cjs` 的 53 条**（那是脚本内部断言，格式不同）。
 *   于是文档里长期少算 53，还被复制到三份文件里。
 *   独立盲评把这个错误抓了出来。
 *
 * 结论：报告里的数字不能靠手抄。这个脚本就是唯一的取数口径。
 *
 * 用法：
 *   node tools/test-counts.cjs            # 打印汇总
 *   node tools/test-counts.cjs --json     # 机器可读
 */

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
  const pkg = JSON.parse(require('node:fs').readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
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

function main() {
  const asJson = process.argv.includes('--json');
  const fs = require('node:fs');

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

  const result = {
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

  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  process.stdout.write([
    `取数时刻：${result.generatedAt}`,
    '',
    `逻辑测试（test/logic.test.cjs）  ${logic.tests} 项  通过 ${logic.pass}  失败 ${logic.fail}`,
    `Node 测试（node --test）         ${node.tests} 项  通过 ${node.pass}  失败 ${node.fail}`,
    `─────────────────────────────────────────────`,
    `npm run test:core 合计           ${coreTotal} 项`,
    `npm run test:future              ${future.tests} 项  通过 ${future.pass}  失败 ${future.fail}`,
    '',
    `测试文件：脚本引用 ${fileCounts.inScripts} 个 / 磁盘 ${fileCounts.onDisk} 个`
      + (fileCounts.consistent ? '  ✅ 一致' : '  ❌ 不一致'),
    '',
    result.ok ? '✅ 全部通过，口径自洽' : `❌ 存在问题：\n  - ${failures.join('\n  - ')}`,
    '',
  ].join('\n'));
  process.exitCode = result.ok ? 0 : 1;
}

if (require.main === module) main();

module.exports = { parseNodeTest };
