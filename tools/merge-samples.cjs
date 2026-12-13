'use strict';

/**
 * Validate six chapter-merge and incremental-writing scenarios using a real model and real evidence.
 *
 * This script constructs real course evidence for each adjacent-segment scenario
 * (subtitles plus previously committed note content), runs the real coordinator through ingest -> process -> Markdown assembly,
 * and evaluates the Markdown that is ultimately written to the note. The subject of evaluation is the committed Markdown, not raw model output.
 *
 * Evaluate Markdown because correct model output is still a failure when assembly or merging drops content before the user sees it.
 * Acceptance requirement 7 explicitly defines the written Markdown as the final artifact to review.
 *
 * Key design: the previously written body is taken from a real E1 course note rather than fabricated:
 * Only real prior content can reproduce the condition in which the model must continue after reading an existing note.
 *
 * Usage:
 *   $env:DEEPSEEK_API_KEY = key        # or use --key to read from a credentials file
 *   node tools/merge-samples.cjs [--repeat 2]
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const https = require('node:https');

const ROOT = path.resolve(__dirname, '..');
const { resolveModelRequestConfig } = require('../ai/model-request-config');
const r = (p) => require(path.join(ROOT, p));

const { PipelineCoordinator } = r('application/pipeline-coordinator');
const { JobStore } = r('infrastructure/job-store');
const { AssetStore } = r('infrastructure/asset-store');
const { createCoverageStore } = r('infrastructure/coverage-store');
const assembler = r('note/markdown-assembler');
const contextLib = r('domain/course-context');
const evidenceLib = r('ai/evidence-builder');
const parserLib = r('ai/response-parser');
const retryLib = r('ai/retry-policy');
const promptLib = r('ai/prompts/follow-note');
const formulaGuard = r('ai/formula-guard');
const { createMediaFingerprint, JOB_STATUS } = r('contracts');

/* ------------------------------------------------------------------ */
/* 模型调用                                                            */
/* ------------------------------------------------------------------ */

function postJson(url, body, headers, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 400)}`));
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error(`bad json: ${text.slice(0, 200)}`)); }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/** Match main.js ModelAdapter behavior: use deepseek-chat, with optional image input. */
function makeModel(apiKey) {
  let calls = 0;
  return {
    name: 'deepseek-chat',
    get calls() { return calls; },
    async generate({ system, message, images = [], signal }) {
      calls += 1;
      const content = [{ type: 'text', text: message }];
      for (const img of images) {
        // Do not attach images here: the scenario is reproducible from subtitle evidence; images are validated separately during real playback.
        void img;
      }
      const body = {
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content },
        ],
        temperature: 0.3,
        max_tokens: resolveModelRequestConfig({ task: 'golden' }).maxTokens,
        response_format: { type: 'json_object' },
      };
      if (signal?.aborted) throw Object.assign(new Error('cancelled'), { kind: 'CANCELLED' });
      const res = await postJson('https://api.deepseek.com/chat/completions', body, {
        Authorization: `Bearer ${apiKey}`,
      });
      const choice = res.choices?.[0];
      return {
        raw: choice?.message?.content || '',
        finishReason: choice?.finish_reason || 'stop',
        usage: res.usage,
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* 协调器 harness                                                      */
/* ------------------------------------------------------------------ */

const NOTE = '课程/合并样本.md';
const media = createMediaFingerprint({
  provider: 'bilibili', sourceKey: 'bilibili:BV1Jc6TYoEzQ#p3', durationMs: 1143000,
});

const HANDWRITTEN = '  （手写基线：这是用户自己写的内容，AI 不得改动。）\n';

/**
 * Build the previously written context by processing a prerequisite segment first and using its actual generated output.
 *
 * A previous approach used a fixed section from the E1 note as context. Its topic often did not match
 * the target (for example, an example problem versus Gauss's law), or the note did not contain an example section at all.
 * When context and evidence were unrelated, the model could only create a new section; the test measured a bad setup rather than merge behavior.
 *
 * Run two segments sequentially: generate and commit the first, then generate the second using the first segment's output as context.
 * This matches real follow mode, where adjacent segments use the preceding segment's result as context.
 */
const PRIOR = {
  // Opening of example problem 2: choose a surface, then calculate flux (actual classroom order).
  example: [
    { id: 'sub-001', startMs: 96000, endMs: 101000, text: '我们看一个例题' },
    { id: 'sub-002', startMs: 101000, endMs: 106000, text: '求无限长均匀带电直线的电场' },
    { id: 'sub-003', startMs: 106000, endMs: 111000, text: '第一个问题是这个面应该怎么选' },
    { id: 'sub-004', startMs: 111000, endMs: 116000, text: '我们选一个圆柱面' },
    { id: 'sub-005', startMs: 116000, endMs: 122000, text: '让圆柱的轴和带电直线重合' },
    { id: 'sub-006', startMs: 122000, endMs: 128000, text: '然后算通过这个面的通量' },
    { id: 'sub-007', startMs: 128000, endMs: 134000, text: '上下底面通量是零' },
    { id: 'sub-008', startMs: 134000, endMs: 140000, text: '侧面是E乘上2派r乘上L' },
  ],
  // Integral and differential forms of Gauss's law.
  gauss: [
    { id: 'sub-001', startMs: 120000, endMs: 126000, text: '电场的高斯定律' },
    { id: 'sub-002', startMs: 126000, endMs: 132000, text: '积分形式就是电场的面积分等于电荷除以epsilon0' },
    { id: 'sub-003', startMs: 132000, endMs: 138000, text: '它说明已知一个闭合面上所有点的电场' },
    { id: 'sub-004', startMs: 138000, endMs: 144000, text: '就能算出这个面所包围的总电荷' },
    { id: 'sub-005', startMs: 144000, endMs: 150000, text: '微分形式写的是散度等于rho除以epsilon0' },
    { id: 'sub-006', startMs: 150000, endMs: 156000, text: '散度只和该点的体电荷密度有关' },
  ],
};

function makeHarness({ apiKey, initialNote, legacy = false }) {
  const notes = new Map([[NOTE, initialNote]]);
  let jobText = null;
  let coverageText = null;

  const jobStore = new JobStore({
    read: async () => jobText,
    write: async (t) => { jobText = t; },
    backup: async () => {},
  });
  const coverage = createCoverageStore({
    read: async () => coverageText,
    write: async (t) => { coverageText = t; },
  });
  const assetStore = new AssetStore({
    exists: async () => false, mkdir: async () => {},
    writeBinary: async () => {}, usedBytes: async () => 0, baseDir: 'assets',
  });
  const noteIo = {
    read: async (p) => (notes.get(p) === undefined ? null : notes.get(p)),
    commit: async (job, raw, text) => {
      if (notes.get(job.targetPath) !== raw) throw new Error('笔记在提交前已改变');
      notes.set(job.targetPath, text);
    },
  };

  const model = makeModel(apiKey);
  const coordinator = new PipelineCoordinator({
    jobStore, assetStore, coverage, model,
    assembler, context: contextLib, notes: noteIo, evidence: evidenceLib,
    parser: parserLib, retry: retryLib, prompt: promptLib,
    sleep: async () => {},
    guardFormula: (draft, bundle) => {
      const check = formulaGuard.checkDifferentialEvidence(draft, bundle);
      if (check.ok) return { draft, softened: false };
      return formulaGuard.softenUnsupportedDifferentials(draft, { missing: check.missing });
    },
  });

  /**
   * A/B comparison: restore the pre-fix behavior in which context was not passed into the prompt.
   *
   * Before the fix, generateAndCommit built contextView only when the caller supplied courseContext.
   * The production path never supplied it, so contextView was always empty and the model could not see
   * the previously written note body or the existing section list.
   *
   * Do not duplicate the old implementation. Intercept buildContextView and return an empty string instead,
   * ensuring the fixed (A) and pre-fix (B) cases use the same pipeline
   * and differ only in whether context reaches the prompt. Otherwise, the comparison could measure unrelated changes.
   */
  if (legacy) {
    coordinator.context = {
      ...contextLib,
      buildContextView: () => '',
    };
  }

  return { coordinator, jobStore, coverage, notes, model, get note() { return notes.get(NOTE); } };
}

let seq = 0;
function ingestInput(range, subtitles, { jobId } = {}) {
  seq += 1;
  return {
    jobId: jobId || `job:sample-${seq}`,
    courseId: 'bilibili:BV1Jc6TYoEzQ#p3',
    sessionId: `sess:sample-${seq}`,
    segmentId: `seg:sample-${seq}`,
    media,
    targetPath: NOTE,
    range,
    samples: [],
    subtitles,
    nowMs: Date.now(),
  };
}

/* ------------------------------------------------------------------ */
/* 6 类样本（证据为真实课堂字幕风格的内容）                             */
/* ------------------------------------------------------------------ */

/**
 * Each sample represents a second segment; its prior context comes from the real E1 course note.
 * Express expected outcomes as machine-checkable fields:
 *   expectNewSection: whether creating a new section is allowed or expected.
 *   mustKeep: keywords that must appear in the body so new knowledge is not lost.
 *   mustNotDuplicate: content that must not be repeated in full because existing knowledge should not be restated.
 */
const SAMPLES = [
  {
    id: 'S1-完全重复同一道例题',
    theme: '高斯',
    intent: '同一道例题被完整重讲一遍，没有任何新内容',
    subtitles: [
      { id: 'sub-001', startMs: 174000, endMs: 178000, text: '我们再来看看这个例题' },
      { id: 'sub-002', startMs: 178000, endMs: 183000, text: '还是求无限长均匀带电直线的电场' },
      { id: 'sub-003', startMs: 183000, endMs: 188000, text: '第一个问题还是这个面应该怎么选' },
      { id: 'sub-004', startMs: 188000, endMs: 193000, text: '我们选圆柱面' },
      { id: 'sub-005', startMs: 193000, endMs: 199000, text: '然后把通量算出来' },
      { id: 'sub-006', startMs: 199000, endMs: 205000, text: '结果就是rhoL乘上L除以epsilon0' },
      { id: 'sub-007', startMs: 205000, endMs: 210000, text: '好这个题就讲到这里' },
    ],
    expectNewSection: false,
    mustKeep: ['例题'],
    mustNotDuplicate: ['圆柱', '怎么选'],
  },
  {
    id: 'S2-同一例题的新推导步骤',
    theme: '高斯',
    intent: '同一道例题继续推进：代入定理、积分、得到结果',
    subtitles: [
      { id: 'sub-001', startMs: 210000, endMs: 216000, text: '接着刚才那个题往下做' },
      { id: 'sub-002', startMs: 216000, endMs: 222000, text: '现在把通量的结果代到高斯定理右边' },
      { id: 'sub-003', startMs: 222000, endMs: 229000, text: '左边是E乘上2派r乘上L' },
      { id: 'sub-004', startMs: 229000, endMs: 236000, text: '右边是rhoL乘上L除以epsilon0' },
      { id: 'sub-005', startMs: 236000, endMs: 243000, text: '把L约掉' },
      { id: 'sub-006', startMs: 243000, endMs: 250000, text: '就得到E等于rhoL除以2派epsilon0乘r' },
      { id: 'sub-007', startMs: 250000, endMs: 256000, text: '注意这个r是场点到直线的距离' },
    ],
    expectNewSection: false,
    mustKeep: ['2', 'epsilon0'],
    mustNotDuplicate: [],
  },
  {
    id: 'S3-已有公式增加新条件',
    theme: '高斯',
    intent: '对已讲的高斯定理补充适用条件',
    subtitles: [
      { id: 'sub-001', startMs: 256000, endMs: 262000, text: '刚才说的高斯定理' },
      { id: 'sub-002', startMs: 262000, endMs: 268000, text: '补充一个重要的条件' },
      { id: 'sub-003', startMs: 268000, endMs: 275000, text: '这个定律对静电场成立' },
      { id: 'sub-004', startMs: 275000, endMs: 282000, text: '对时变的场也是成立的' },
      { id: 'sub-005', startMs: 282000, endMs: 290000, text: '但是如果介质不连续' },
      { id: 'sub-006', startMs: 290000, endMs: 298000, text: '微分形式就失效了' },
      { id: 'sub-007', startMs: 298000, endMs: 305000, text: '因为微分要求连续' },
    ],
    expectNewSection: false,
    mustKeep: ['不连续', '失效'],
    mustNotDuplicate: [],
  },
  {
    id: 'S4-前段错误后段纠正',
    theme: '高斯',
    intent: '老师纠正前面说错的地方',
    subtitles: [
      { id: 'sub-001', startMs: 305000, endMs: 311000, text: '刚才我这里写错了' },
      { id: 'sub-002', startMs: 311000, endMs: 317000, text: '那个系数不是2派' },
      { id: 'sub-003', startMs: 317000, endMs: 323000, text: '应该是4派epsilon0' },
      { id: 'sub-004', startMs: 323000, endMs: 330000, text: '大家把前面的改一下' },
      { id: 'sub-005', startMs: 330000, endMs: 337000, text: 'E等于rhoL除以2派epsilon0 r 这个是对的' },
      { id: 'sub-006', startMs: 337000, endMs: 344000, text: '抱歉刚才口误' },
    ],
    expectNewSection: false,
    mustKeep: ['更正', '4'],
    mustNotDuplicate: [],
  },
  {
    id: 'S5-纯重复强调无新知识',
    theme: '高斯',
    intent: '反复强调同一个结论，没有新增知识',
    subtitles: [
      { id: 'sub-001', startMs: 344000, endMs: 350000, text: '再强调一遍' },
      { id: 'sub-002', startMs: 350000, endMs: 356000, text: '积分积出来的就是电荷' },
      { id: 'sub-003', startMs: 356000, endMs: 362000, text: '微分微出来的就是电荷密度' },
      { id: 'sub-004', startMs: 362000, endMs: 368000, text: '这一点一定要记住' },
      { id: 'sub-005', startMs: 368000, endMs: 374000, text: '考试要考' },
    ],
    expectNewSection: false,
    mustKeep: [],
    mustNotDuplicate: ['高斯定理表明', 'Maxwell'],
  },
  {
    id: 'S6-标题相似但内容不同',
    theme: '高斯',
    intent: '进入全新的独立知识点：电位（虽然是同一门课）',
    subtitles: [
      { id: 'sub-001', startMs: 374000, endMs: 380000, text: '下面我们讲一个新的东西' },
      { id: 'sub-002', startMs: 380000, endMs: 386000, text: '标量电位' },
      { id: 'sub-003', startMs: 386000, endMs: 392000, text: '因为静电场是保守场' },
      { id: 'sub-004', startMs: 392000, endMs: 399000, text: '旋度等于零' },
      { id: 'sub-005', startMs: 399000, endMs: 406000, text: '所以可以引入一个标量函数' },
      { id: 'sub-006', startMs: 406000, endMs: 413000, text: 'E等于负的梯度phi' },
      { id: 'sub-007', startMs: 413000, endMs: 420000, text: '这个phi就叫标量电位' },
    ],
    expectNewSection: true,
    mustKeep: ['电位'],
    mustNotDuplicate: [],
  },
];

/* ------------------------------------------------------------------ */
/* 判定                                                                */
/* ------------------------------------------------------------------ */

/** Create a clean starting note with only frontmatter, the lesson-note heading, and one handwritten line. */
function baseNote() {
  return `---\nvideo: BV1Jc6TYoEzQ\n---\n\n## 随堂笔记\n\n${HANDWRITTEN}`;
}

/** Convert a subtitle group into a segment interval. */
function rangeOf(cues) {
  return { startMs: cues[0].startMs, endMs: cues[cues.length - 1].endMs };
}

/** Extract the lesson-note body from the final Markdown. */
function bodyOf(markdown) {
  const lines = String(markdown || '').split('\n');
  const start = lines.findIndex((l) => /^#{1,6}\s+随堂笔记\s*$/.test(l.trim()));
  if (start < 0) return '';
  return lines.slice(start + 1).join('\n');
}

/** Normalize LaTeX notation for comparison, such as \varepsilon_0 and \varepsilon _{0} to epsilon0. */
function normalizeForMatch(text) {
  return String(text || '')
    .replace(/\\varepsilon/g, 'epsilon')
    .replace(/\\epsilon/g, 'epsilon')
    .replace(/\\rho/g, 'rho')
    .replace(/\\pi/g, 'pi')
    .replace(/\\varphi/g, 'phi')
    .replace(/\\phi/g, 'phi')
    .replace(/\\[a-zA-Z]+/g, ' ') // Remove other commands so they do not affect text comparison.
    // Subscript and superscript formatting does not change symbol identity; \varepsilon_0 and epsilon0 represent the same symbol.
    .replace(/[{}$\\]/g, ' ')
    .replace(/[_^]\s*/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * Evaluate one sample and return a structured result without throwing.
 *
 * For duplicate-content detection, the requirement is to avoid repeating a complete explanation,
 * while allowing a brief transition sentence that reconnects the current segment to the earlier reasoning.
 * Do not reject individual shared keywords. Measure the density of prior-context keywords in the newly added body instead:
 * one or two occurrences are normal continuity; repeating a whole passage is the defect.
 */
function judge(before, after, sample) {
  const beforeSections = assembler.existingSections(before);
  const afterSections = assembler.existingSections(after);
  const body = bodyOf(after);
  const guardMarkers = (after.match(/<!-- vm-guard:[^>]*-->/g) || []).length;
  // After F-01, the legacy uncertainty placeholder is no longer written into the note body.
  // Program-generated formula downgrades use an inline blockquote, while model uncertainty is rendered in a collapsed callout.
  // Count the two outputs separately so reports can distinguish a guard rewrite from uncertainty expressed by the model.
  const pendingNotes = (after.match(/^> \*\*公式已降级\*\*：/gm) || []).length;
  const uncertainBlocks = (after.match(/^> \[!question\]- 待核实$/gm) || []).length;
  const handKept = after.includes(HANDWRITTEN.trim());

  const newSections = afterSections.slice(beforeSections.length);
  const added = after.slice(before.length);
  const addedNorm = normalizeForMatch(added);
  const bodyNorm = normalizeForMatch(body);

  // Compare keyword hits against normalized text; the model may use \varepsilon_0 rather than the literal form epsilon0.
  const mustKeepMissing = sample.mustKeep.filter((k) => !bodyNorm.includes(normalizeForMatch(k)));

  // Treat repeated content as duplication only when prior-context keywords are dense in the new passage (at least three hits).
  const duplicateCounts = {};
  for (const k of sample.mustNotDuplicate || []) {
    const needle = normalizeForMatch(k);
    if (!needle) continue;
    let count = 0;
    let from = 0;
    for (;;) {
      const at = addedNorm.indexOf(needle, from);
      if (at < 0) break;
      count += 1;
      from = at + needle.length;
    }
    duplicateCounts[k] = count;
  }
  const mustNotDuplicateViolated = Object.keys(duplicateCounts)
    .filter((k) => duplicateCounts[k] >= (sample.repeatThreshold || 3));

  return {
    newSections: newSections.map((s) => s.title),
    sectionCount: { before: beforeSections.length, after: afterSections.length },
    handKept,
    guardMarkers,
    pendingNotes,
    uncertainBlocks,
    addedChars: added.length,
    newSectionExpected: sample.expectNewSection,
    newSectionOk: sample.expectNewSection ? newSections.length >= 1 : newSections.length === 0,
    mustKeepOk: mustKeepMissing.length === 0,
    mustKeepMissing,
    mustNotDuplicateViolated,
    duplicateCounts,
    added,
    body,
  };
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function readKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  const cred = path.join(os.homedir(), '.dsh', '.credentials.yaml');
  if (fs.existsSync(cred)) {
    const m = /^\s+DEEPSEEK_API_KEY:\s*(\S+)/m.exec(fs.readFileSync(cred, 'utf8'));
    if (m) return m[1].trim();
  }
  return '';
}

(async () => {
  const apiKey = readKey();
  if (!apiKey) { console.error('缺少 DEEPSEEK_API_KEY'); process.exitCode = 1; return; }
  const repeat = Number(arg('repeat', '1'));
  const only = arg('only', '');
  const legacy = process.argv.includes('--legacy');

  console.log(`提示词版本：${promptLib.PROMPT_VERSION}；每样本重复 ${repeat} 次`);
  console.log(`模式：${legacy ? 'B 组（修复前：上下文不进提示词）' : 'A 组（修复后：上下文进提示词）'}\n`);

  const results = [];
  for (const sample of SAMPLES) {
    if (only && !sample.id.includes(only)) continue;
    for (let run = 1; run <= repeat; run += 1) {
      // Run both segments sequentially: generate and commit the prerequisite first, then use its result as context for the target.
      // This matches real follow mode; fixed context could create false failures when it is unrelated to the evidence.
      const h = makeHarness({ apiKey, initialNote: baseNote(), legacy });
      const prior = PRIOR[sample.prior || 'example'];
      let priorStatus = 'skipped';
      try {
        const ing = await h.coordinator.ingest(ingestInput(rangeOf(prior), prior));
        if (!ing.covered) {
          const proc = await h.coordinator.process(ing.job.jobId, {});
          priorStatus = proc.status || 'unknown';
        } else priorStatus = 'covered';
      } catch (e) { priorStatus = `exception:${e.message.slice(0, 60)}`; }

      const before = h.note;
      const times = sample.subtitles;
      const range = rangeOf(times);

      let status = 'unknown';
      let error = '';
      try {
        const ing = await h.coordinator.ingest(ingestInput(range, times));
        if (ing.covered) { status = 'covered'; }
        else {
          const proc = await h.coordinator.process(ing.job.jobId, {});
          status = proc.status || 'unknown';
          if (!proc.ok) error = proc.reason || '';
        }
      } catch (e) {
        status = 'exception';
        error = e.message;
      }

      const after = h.note;
      const verdict = judge(before, after, sample);
      results.push({ sample, run, status, error, verdict });

      const flag = status === 'committed' && verdict.newSectionOk && verdict.mustKeepOk
        && verdict.mustNotDuplicateViolated.length === 0 && verdict.handKept;
      console.log(`[${flag ? 'PASS' : 'CHECK'}] ${sample.id} run${run}`);
      console.log(`   task=${status}${error ? ` (${error.slice(0, 80)})` : ''}`);
      console.log(`   章节 ${verdict.sectionCount.before} → ${verdict.sectionCount.after}` +
        `${verdict.newSections.length ? ` 新建: ${JSON.stringify(verdict.newSections)}` : ' 未新建'}` +
        `  期望${sample.expectNewSection ? '新建' : '不新建'} → ${verdict.newSectionOk ? 'OK' : 'MISMATCH'}`);
      console.log(`   手写保留=${verdict.handKept} 护栏标记=${verdict.guardMarkers} 公式降级=${verdict.pendingNotes} 待核实区块=${verdict.uncertainBlocks}`);
      if (!verdict.mustKeepOk) console.log(`   ❗ 丢了必须保留的知识：${verdict.mustKeepMissing.join(', ')}`);
      if (verdict.mustNotDuplicateViolated.length) {
        console.log(`   ⚠ 重复了旧内容：${verdict.mustNotDuplicateViolated.join(', ')}`);
      }
      console.log(`   新增 ${verdict.addedChars} 字符`);
      console.log(`   --- 本段新增正文（前 400 字）---`);
      console.log(verdict.added.trim().slice(0, 400).replace(/^/gm, '   '));
      console.log('');
    }
  }

  // Summary.
  console.log('\n=== 汇总 ===');
  const bySample = new Map();
  for (const r of results) {
    if (!bySample.has(r.sample.id)) bySample.set(r.sample.id, []);
    bySample.get(r.sample.id).push(r);
  }
  let pass = 0;
  for (const [id, runs] of bySample) {
    const ok = runs.filter((x) => x.status === 'committed' && x.verdict.newSectionOk
      && x.verdict.mustKeepOk && x.verdict.mustNotDuplicateViolated.length === 0 && x.verdict.handKept).length;
    pass += ok;
    console.log(`${id}: ${ok}/${runs.length} 通过  章节新建实际=${JSON.stringify(runs.map((x) => x.verdict.newSections.length))}`);
  }
  console.log(`\n合计 ${results.length} 次：${pass} 通过`);
  const covered = results.filter((x) => x.status === 'covered').length;
  if (covered) console.log(`其中被覆盖去重短路：${covered} 次`);
  if (pass < results.length) process.exitCode = 2;
})().catch((e) => { console.error('样本执行异常：', e); process.exitCode = 1; });
