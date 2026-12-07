'use strict';

/**
 * 空 catch 检查：CI 闸门与自测样本。
 *
 * 为什么需要自测：早期闸门只写了 `catch\s*\([^)]*\)\s*\{\s*\}`，
 * 匹配不到 `.catch(() => {})`，于是 2.0 新架构里四处"吞掉存储异常"的空 catch
 * 一直在 CI 绿的情况下存在。没有自测的检查规则无法证明它有效。
 *
 * 扫描范围：2.0 新架构层（contracts / domain / ai / note / infrastructure / application）。
 * 旧的 main.js、follow.js、capture.js 尚未接线，本轮不改动，也不纳入闸门。
 *
 * 用法：
 *   node tools/check-empty-catch.cjs            # 扫描，有命中则退出码 1
 *   node tools/check-empty-catch.cjs --self-test # 只跑正反样本
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCAN_TARGETS = [
  'contracts.js',
  'domain',
  'ai',
  'note',
  'infrastructure',
  'application',
  'adapters',
];

/** 两种形态都要覆盖：语句式 try/catch 与 Promise 的 .catch()。 */
const PATTERNS = [
  { label: 'try/catch 空块', re: /\bcatch\s*\([^)]*\)\s*\{\s*\}/g },
  { label: 'Promise .catch 空块', re: /\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}/g },
];

/**
 * 去掉注释但保留换行，使行号与原文对齐。
 *
 * 注释不是"错误处理行为"：`catch (e) { /* 可选 *\/ }` 仍然是什么都没做，
 * 因此不提供注释豁免——豁免只能来自真实的处理语句或显式白名单。
 */
function stripComments(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (match, prefix) => prefix + ' '.repeat(match.length - prefix.length));
}

/** 命中判定抽出来，供扫描与自测共用，避免"自测过的规则"和"实际用的规则"不是同一份。 */
function findEmptyCatch(source) {
  const clean = stripComments(source);
  const hits = [];
  for (const { label, re } of PATTERNS) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(clean)) !== null) {
      const line = clean.slice(0, match.index).split('\n').length;
      hits.push({ line, label, text: String(source).split('\n')[line - 1]?.trim() ?? '' });
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}

const SELF_TEST_SAMPLES = [
  { code: 'try { a(); } catch (e) {}', expect: 1, why: '语句式空 catch' },
  { code: '        } catch (_) {}', expect: 1, why: '下划线参数空 catch' },
  { code: 'promise.catch(() => {});', expect: 1, why: 'Promise 空 catch（早期漏掉这一形态）' },
  { code: 'task.catch(err => {})', expect: 1, why: '具名参数空 catch' },
  { code: 'await p.catch(() => {\n});', expect: 1, why: '空 catch 跨行' },
  { code: 'try { a(); } catch (e) { /* 可选清理 */ }', expect: 1, why: '注释不构成处理，仍算空 catch' },
  { code: 'try { a(); } catch (e) { log(e); }', expect: 0, why: '有处理的 catch' },
  { code: 'p.catch((e) => { log(e); });', expect: 0, why: '有处理的 Promise catch' },
  { code: 'p.catch(() => { this.n = 1; });', expect: 0, why: 'catch 里有副作用' },
  { code: '// try { a(); } catch (e) {}', expect: 0, why: '注释掉的代码不算命中' },
  { code: 'this.tail = task.then(() => {}, (e) => { this.lastError = e; });', expect: 0, why: '串行队列显式记录错误即可放行' },
];

function runSelfTest() {
  let failed = 0;
  for (const sample of SELF_TEST_SAMPLES) {
    const hits = findEmptyCatch(sample.code);
    const ok = hits.length === sample.expect;
    if (!ok) {
      failed += 1;
      console.error(`❌ 自测失败：${sample.why}\n   样本：${JSON.stringify(sample.code)}\n   期望 ${sample.expect} 命中，实际 ${hits.length}`);
    }
  }
  if (failed) {
    console.error(`空 catch 检查自测未通过：${failed} 项`);
    return false;
  }
  console.log(`✅ 空 catch 检查自测通过（${SELF_TEST_SAMPLES.length} 项样本）`);
  return true;
}

function collectFiles(target) {
  const abs = path.join(ROOT, target);
  if (!fs.existsSync(abs)) return [];
  const stat = fs.statSync(abs);
  if (stat.isFile()) return [abs];
  const out = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const child = path.join(abs, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(path.relative(ROOT, child)));
    else if (entry.name.endsWith('.js') || entry.name.endsWith('.cjs') || entry.name.endsWith('.mjs')) out.push(child);
  }
  return out;
}

function scan() {
  const files = SCAN_TARGETS.flatMap(collectFiles);
  const findings = [];
  for (const file of files) {
    for (const hit of findEmptyCatch(fs.readFileSync(file, 'utf8'))) {
      findings.push({ file: path.relative(ROOT, file), ...hit });
    }
  }
  return { files, findings };
}

if (process.argv.includes('--self-test')) {
  process.exit(runSelfTest() ? 0 : 1);
}

if (!runSelfTest()) process.exit(1);

const { files, findings } = scan();
if (findings.length) {
  console.error(`❌ 发现 ${findings.length} 处空 catch（扫描 ${files.length} 个文件）：`);
  for (const f of findings) console.error(`  ${f.file}:${f.line}  [${f.label}]  ${f.text}`);
  console.error('空 catch 会掩盖任务状态写入失败，请改为记录或处理异常，或删掉多余的捕获。');
  process.exit(1);
}
console.log(`✅ 空 catch 检查通过（扫描 ${files.length} 个文件，无命中）`);
