'use strict';

/**
 * Golden Set comparison tool (offline stage).
 *
 * This tool **does not call a model**. It performs three tasks:
 *   1. Build production-shaped request bodies for all 24 samples using the current prompt and report their sizes.
 *   2. Run machine-checkable criteria against two supplied note bodies (outputs from the old and new prompts).
 *   3. Generate a Markdown report that explicitly distinguishes conclusions supported by evidence from those not yet verified.
 *
 * Why these stages must remain separate: if this script called the model and assigned its own score,
 * a score such as "4.2/5" would be a number invented by the script rather than a real evaluation.
 * A person or independent evaluator must run the live model evaluation and provide its outputs to this tool.
 *
 * Usage:
 *   node tools/golden-set-report.cjs
 *   node tools/golden-set-report.cjs --output docs/quality/golden-set-report.md
 *   node tools/golden-set-report.cjs --pairs docs/quality/pairs.json
 *
 * `pairs.json` shape:
 *   [{ "sampleKey": "...", "baseline": "...", "candidate": "..." }]
 */

const fs = require('node:fs');
const path = require('node:path');

const { GOLDEN_SAMPLES, provenanceSummary, CATEGORIES } = require('../ai/golden-set');
const { buildAll, requestStats } = require('../ai/golden-set-runner');
const { compareGoldenSet, evaluateNote } = require('../ai/note-quality-rubric');
const { resolveModelRequestConfig } = require('../ai/model-request-config');
const { PROMPT_VERSION } = require('../ai/prompts/follow-note');

function parseArgs(argv) {
  const args = { output: null, pairs: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output') args.output = argv[i + 1];
    else if (argv[i] === '--pairs') args.pairs = argv[i + 1];
  }
  return args;
}

function buildReport({ pairs = null } = {}) {
  const built = buildAll(GOLDEN_SAMPLES);
  const stats = built.map(requestStats);
  const summary = provenanceSummary();

  const lines = [];
  lines.push('# Golden Set 报告（离线部分）');
  lines.push('');
  lines.push(`- 提示词版本：\`${PROMPT_VERSION}\``);
  lines.push(`- 样本数：${GOLDEN_SAMPLES.length}`);
  lines.push(`- 来源分布：${Object.entries(summary).map(([k, v]) => `${k} ${v}`).join('，')}`);
  lines.push('- 本报告由 `tools/golden-set-report.cjs` 生成，**不包含模型调用结果**。');
  lines.push('');

  lines.push('## 一、样本清单');
  lines.push('');
  lines.push('| 样本 | 类别 | 来源 | 字幕条数 | 截图数 | 请求字符数 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const [i, sample] of GOLDEN_SAMPLES.entries()) {
    const stat = stats[i];
    lines.push(
      `| \`${sample.key}\` | ${sample.categories.join(' / ')} | ${sample.provenance} | ${stat.subtitleCount} | ${stat.frameCount} | ${stat.totalChars} |`,
    );
  }
  lines.push('');

  lines.push('## 二、请求体积');
  lines.push('');
  const systemChars = stats[0]?.systemChars ?? 0;
  const maxMsg = stats.reduce((m, s) => Math.max(m, s.messageChars), 0);
  lines.push(`- 系统提示词恒定 ${systemChars} 字符（缓存命中的前提）`);
  lines.push(`- 用户消息最大 ${maxMsg} 字符（样本 ${stats.find((s) => s.messageChars === maxMsg)?.sampleKey}）`);
  lines.push(`- 运行时输出预算 ``max_tokens: ${resolveModelRequestConfig({ task:'golden' }).maxTokens}``（来自 ai/model-request-config 的 golden 档位）；输入过长会挤压有效正文，这条要看真实调用日志，不是靠估算。`);
  lines.push('');

  lines.push('## 三、机器判据（可审计部分）');
  lines.push('');
  lines.push('这些判据能抓住"明显不合格"，抓不住"讲得好不好"。');
  lines.push('');

  if (!pairs || !pairs.length) {
    lines.push('> 尚未提供对照正文。使用 `--pairs <file>` 传入 baseline/candidate 正文后再生成此节。');
    lines.push('');
    lines.push('对照组需要由**真实模型调用**产生。本仓库不在 CI 里调模型，因此这一节必须由人工触发。');
  } else {
    const report = compareGoldenSet(pairs);
    lines.push(`共 ${report.sampleCount} 组对照。`);
    lines.push('');
    lines.push('| 样本 | 旧-转述数 | 新-转述数 | 旧-模板化 | 新-模板化 | 旧-违规 | 新-违规 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const row of report.rows) {
      lines.push(
        `| \`${row.sampleKey}\` | ${row.baseline.observerHits} | ${row.candidate.observerHits} | ${row.baseline.templated ? '是' : '否'} | ${row.candidate.templated ? '是' : '否'} | ${row.baseline.violations.join(',') || '—'} | ${row.candidate.violations.join(',') || '—'} |`,
      );
    }
    lines.push('');
    lines.push(`- 转述总数：旧 ${report.summary.baselineObserverTotal} → 新 ${report.summary.candidateObserverTotal}`);
    lines.push(`- 模板化样本数：旧 ${report.summary.baselineTemplatedSamples} → 新 ${report.summary.candidateTemplatedSamples}`);
    lines.push('');
    lines.push('**以上不是质量结论。** 下列维度必须人评或独立盲评：');
    for (const item of report.summary.humanReviewRequired) lines.push(`- ${item}`);
  }
  lines.push('');

  lines.push('## 四、覆盖矩阵');
  lines.push('');
  lines.push('| 类别 | 样本数 |');
  lines.push('| --- | --- |');
  for (const category of Object.values(CATEGORIES)) {
    lines.push(`| ${category} | ${GOLDEN_SAMPLES.filter((s) => s.categories.includes(category)).length} |`);
  }
  lines.push('');

  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let pairs = null;
  if (args.pairs) {
    const raw = fs.readFileSync(path.resolve(args.pairs), 'utf8');
    pairs = JSON.parse(raw);
  }
  const text = buildReport({ pairs });
  if (args.output) {
    const out = path.resolve(args.output);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${text}\n`, 'utf8');
    process.stdout.write(`written: ${out}\n`);
  } else {
    process.stdout.write(`${text}\n`);
  }
}

if (require.main === module) main();

module.exports = { buildReport };
