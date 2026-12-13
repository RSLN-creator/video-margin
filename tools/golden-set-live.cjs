'use strict';

/**
 * Golden Set comparison against a real model.
 *
 * Responsibilities relative to `tools/golden-set-report.cjs`:
 *   The report script only **builds** request bodies; it does not access the network and can be unit-tested.
 *   This script calls DeepSeek and scores the response with `note-quality-rubric`.
 *   Reports must distinguish correct request construction from actual model output quality. Unit tests cover the former;
 *   only a live run can establish the latter.
 *
 * Usage:
 *   node tools/golden-set-live.cjs [--limit N] [--out path] [--model deepseek-flash]
 *
 * Credential sources: the `DEEPSEEK_API_KEY` environment variable or the same key in `~/.dsh/credentials.yaml`.
 * Never print, persist, or include the key in reports.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GOLDEN_SAMPLES } = require('../ai/golden-set');
const { buildAll, requestStats } = require('../ai/golden-set-runner');
const { evaluateNote, NOTE_QUALITY_DIMENSIONS } = require('../ai/note-quality-rubric');
const { PROMPT_VERSION } = require('../ai/prompts/follow-note');
const { resolveModelRequestConfig } = require('../ai/model-request-config');

const API_BASE = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-flash';

function parseArgs(argv) {
  const args = { limit: 0, out: null, model: DEFAULT_MODEL };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--limit') args.limit = Number(argv[++i]) || 0;
    else if (item === '--out') args.out = argv[++i];
    else if (item === '--model') args.model = argv[++i];
  }
  return args;
}

/** Read the API key from the credential store. Access only the exact key; do not fuzzy-match. */
function readKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  const file = path.join(os.homedir(), '.dsh', '.credentials.yaml');
  if (!fs.existsSync(file)) return '';
  const text = fs.readFileSync(file, 'utf8');
  const match = /^\s*DEEPSEEK_API_KEY:\s*(\S+)\s*$/m.exec(text);
  return match ? match[1].trim() : '';
}

async function callModel({ key, model, system, message, signal }) {
  const response = await fetch(`${API_BASE}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: message },
      ],
      // The output budget comes from the shared `golden` profile in `ai/model-request-config`,
      // matching production. Keeping one source of truth prevents evaluation from silently using a different budget.
      max_tokens: resolveModelRequestConfig({ task: 'golden' }).maxTokens,
      stream: false,
      thinking: { type: 'disabled' },
      temperature: 0.3,
    }),
    signal,
  });
  const body = await response.text();
  if (!response.ok) {
    return { ok: false, code: `HTTP_${response.status}`, body: body.slice(0, 400) };
  }
  let data;
  try {
    data = JSON.parse(body);
  } catch (error) {
    return { ok: false, code: 'BAD_JSON', body: body.slice(0, 400) };
  }
  const choice = data?.choices?.[0];
  return {
    ok: true,
    text: choice?.message?.content ?? '',
    finishReason: choice?.finish_reason ?? 'stop',
    usage: data?.usage ?? null,
  };
}

/** Extract the Markdown body from the response. Production requires a JSON wrapper, so parse JSON here as well. */
function extractMarkdown(text) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, reason: '模型返回为空' };
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    const parsed = JSON.parse(candidate);
    const markdown = parsed?.markdown ?? parsed?.draft?.markdown ?? '';
    if (typeof markdown === 'string' && markdown.trim()) return { ok: true, markdown };
    return { ok: false, reason: 'JSON 里没有 markdown 字段' };
  } catch (error) {
    // Truncated JSON must fail. Do not salvage partial text and score an incomplete response as a finished result.
    return { ok: false, reason: `返回不是合法 JSON：${error.message}` };
  }
}

/**
 * Summarize machine-checkable facts instead of inventing an overall score.
 *
 * Of the seven quality dimensions (factual accuracy, logic, teaching, examples, continuity, expression, and formulas), only two are partly machine-checkable.
 * Four others are explicitly marked `machineCheckable: false` because they require human review. A single numeric score
 * could make "the prompt ran successfully" look like "teaching quality passed," which is the behavior prohibited by rule 9 in §6.2 of the project standards:
 * "presenting incomplete work as success."
 */
function summarise(results) {
  const total = results.length || 1;
  const withViolations = results.filter((r) => r.evaluation?.violations?.length).length;
  const sum = (pick) => results.reduce((acc, r) => acc + (pick(r) || 0), 0);
  return {
    sampleCount: results.length,
    withViolationsCount: withViolations,
    withViolationsRate: Math.round((withViolations / total) * 1000) / 10,
    totalObserverHits: sum((r) => r.evaluation?.machine?.observerHits),
    totalMetaHits: sum((r) => r.evaluation?.machine?.metaHits),
    totalTemplateLabels: sum((r) => r.evaluation?.machine?.templateLabels?.length),
    totalFormulas: sum((r) => (r.evaluation?.machine?.formulas?.blocks || 0) + (r.evaluation?.machine?.formulas?.inline || 0)),
    totalPendingChecks: sum((r) => r.evaluation?.machine?.pendingChecks),
    averageChars: Math.round(sum((r) => r.evaluation?.machine?.chars) / total),
    averageLongestParagraph: Math.round(sum((r) => r.evaluation?.machine?.longestParagraph) / total),
    /** Dimensions that cannot be judged automatically; list them honestly for human review. */
    humanOnlyDimensions: NOTE_QUALITY_DIMENSIONS.filter((d) => d.machineCheckable === false).map((d) => d.label),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const key = readKey();
  if (!key) {
    console.error('未找到 DEEPSEEK_API_KEY（环境变量或 ~/.dsh/credentials.yaml）');
    process.exitCode = 2;
    return;
  }

  const samples = args.limit > 0 ? GOLDEN_SAMPLES.slice(0, args.limit) : GOLDEN_SAMPLES;
  const built = buildAll(samples);
  const startedAt = new Date().toISOString();
  const results = [];

  for (const item of built) {
    const controller = new AbortController();
    const stats = requestStats(item);
    process.stdout.write(`· ${item.sampleKey} (${stats.totalChars} 字符) … `);
    let outcome;
    try {
      const response = await callModel({
        key, model: args.model, system: item.system, message: item.message, signal: controller.signal,
      });
      if (!response.ok) {
        outcome = { status: 'request-failed', code: response.code, sample: response.body };
        process.stdout.write(`${response.code}\n`);
      } else {
        const extracted = extractMarkdown(response.text);
        if (!extracted.ok) {
          outcome = { status: 'parse-failed', reason: extracted.reason, raw: String(response.text).slice(0, 600) };
          process.stdout.write(`解析失败（${extracted.reason}）\n`);
        } else {
          const evaluated = evaluateNote(extracted.markdown);
          outcome = {
            status: 'ok',
            markdown: extracted.markdown,
            evaluation: evaluated,
            finishReason: response.finishReason,
            usage: response.usage,
          };
          const chars = evaluated?.machine?.chars ?? 0;
          const bad = evaluated?.violations?.length ?? 0;
          process.stdout.write(`ok（${chars} 字，违规 ${bad} 项）\n`);
        }
      }
    } catch (error) {
      outcome = { status: 'error', reason: error.message };
      process.stdout.write(`异常：${error.message}\n`);
    }
    results.push({
      sampleKey: item.sampleKey,
      promptVersion: item.promptVersion,
      stats,
      warnings: item.warnings,
      ...outcome,
    });
  }

  const scored = results.filter((r) => r.status === 'ok');
  const report = {
    generatedAt: startedAt,
    model: args.model,
    promptVersion: PROMPT_VERSION,
    total: results.length,
    ok: scored.length,
    failed: results.length - scored.length,
    averageDimensions: summarise(scored.map((r) => r)),
    results,
    // Disclose that this run uses **synthetic samples**, not real course segments.
    // It can show that the prompt produces a valid structure with a real model, but it cannot establish teaching quality on actual classroom material.
    disclosure: [
      '样本来自 ai/golden-set.js 的构造样本，不是真实课程录制片段。',
      '样本里的截图只有路径占位，模型没有看到任何像素。',
      '本结果只说明提示词在真实模型上的结构与规范符合度，不构成教学质量验收。',
    ],
  };

  const outPath = args.out || path.join(__dirname, '..', `_golden-live-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`\n完成：${report.ok}/${report.total} 成功，报告写入 ${outPath}`);
  console.log('平均分项：', JSON.stringify(report.averageDimensions));
}

if (require.main === module) main().catch((error) => {
  console.error('失败：', error);
  process.exitCode = 1;
});
