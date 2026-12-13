'use strict';

/**
 * Empty-catch check: CI gate and self-test fixtures.
 *
 * Why a self-test is needed: the original gate checked only `catch\s*\([^)]*\)\s*\{\s*\}`，
 * It did not match `.catch(() => {})`, leaving four empty catches that swallowed storage errors in the 2.0 architecture
 * while CI remained green. A check without a self-test cannot demonstrate that it works.
 *
 * Scan scope: the 2.0 architecture layers (`contracts`, `domain`, `ai`, `note`, `infrastructure`, and `application`).
 * Legacy `main.js`, `follow.js`, and `capture.js` are not yet wired into this gate; they are not modified or scanned in this change.
 *
 * Usage:
 *   node tools/check-empty-catch.cjs            # scan and exit with status 1 when a violation is found
 *   node tools/check-empty-catch.cjs --self-test # run only positive and negative fixtures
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

/** Cover both forms: statement-style `try/catch` and Promise `.catch()`. */
const PATTERNS = [
  { label: 'try/catch 空块', re: /\bcatch\s*\([^)]*\)\s*\{\s*\}/g },
  { label: 'Promise .catch 空块', re: /\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}/g },
];

/**
 * Remove comments but preserve newlines so reported line numbers remain aligned with the source.
 *
 * A comment is not error handling:`catch (e) { /* optional *\/ }` still performs no action,
 * so comments are not exempt. An exemption must come from a real handling statement or an explicit allowlist.
 */
function stripComments(source) {
  return String(source)
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (match, prefix) => prefix + ' '.repeat(match.length - prefix.length));
}

/** Share the violation predicate between scanning and self-tests so the tested rule is exactly the rule used in production. */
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
