'use strict';

/**
 * 章节归并 / 增量写作的 6 类样本验证（真实模型，真实证据）。
 *
 * 这个脚本是什么：对每一类"相邻片段"场景，构造**真实的课程证据**
 * （字幕 + 已写入的笔记正文），走真实协调器（ingest → process → Markdown 组装），
 * 再把最终落进笔记的 Markdown 取出来判定。判的是 Markdown，不是模型原始输出。
 *
 * 为什么必须判 Markdown：模型输出正确但组装/合并环节丢内容，用户看到的仍是坏的。
 * 任务要求第 7 条明确"最终验收的是写入后的 Markdown"。
 *
 * 关键设计——"已写入的正文"是从真实 E1 笔记里取的，不是我编的：
 *   用真实前文才可能复现"模型看到前文后是否续写"这个真实条件。
 *
 * 用法：
 *   $env:DEEPSEEK_API_KEY = key        # 或 --key 读取凭据文件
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

/** 与 main.js 的 ModelAdapter 行为对齐：deepseek-chat，可选图片。 */
function makeModel(apiKey) {
  let calls = 0;
  return {
    name: 'deepseek-chat',
    get calls() { return calls; },
    async generate({ system, message, images = [], signal }) {
      calls += 1;
      const content = [{ type: 'text', text: message }];
      for (const img of images) {
        // 这里不传图：样本靠字幕证据即可复现；图片另行在真实实播里验证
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
 * "已写入的前文"从哪来：先跑一个**前置片段**，用它真实生成的结果当前文。
 *
 * 踩过的坑：最初拿 E1 笔记里的一节当固定前文，结果要么主题对不上
 * （例题 vs 高斯定理），要么干脆没有例题那一节——上下文与证据牛头不对马嘴时，
 * 模型只能新建章节，测出来的是"实验条件错了"，不是归并能力。
 *
 * 正确做法是两段串起来跑：第一段正常生成并写入，第二段在前文基础上生成。
 * 这正是真实跟随的行为：相邻片段本来就该以前一段的结果为上下文。
 */
const PRIOR = {
  // 例题2 的开场：选面 + 算通量（真实课堂顺序）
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
  // 高斯定理的积分与微分形式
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
   * A/B 对照：把"上下文是否真的送进提示词"退回修复前的行为。
   *
   * 修复前的事实：generateAndCommit 只有在调用方传了 courseContext 时才构建
   * contextView，而生产链路从不传 → contextView 恒为空串 → 模型看不到
   * "已写入的正文"和"已有章节清单"。
   *
   * 这里不复制一份旧代码，而是直接拦在 buildContextView 上返回空串，
   * 保证 A 组（修复后）与 B 组（修复前）走的是同一份 pipeline，
   * 唯一差别就是上下文有没有进提示词。否则比出来的可能是别的差异。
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
 * 每个样本 = 一个"第二段"。前文来自真实 E1 笔记。
 * 期望值写成可判定的结构：
 *   expectNewSection: 是否**允许/应当**新建章节
 *   mustKeep: 必须出现在正文里的关键词（新知识不能丢）
 *   mustNotDuplicate: 不应再完整重复的内容（旧知识不该复述）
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

/** 干净的起手笔记：只有 frontmatter、随堂笔记标题和一行手写内容。 */
function baseNote() {
  return `---\nvideo: BV1Jc6TYoEzQ\n---\n\n## 随堂笔记\n\n${HANDWRITTEN}`;
}

/** 一组字幕 → 片段区间。 */
function rangeOf(cues) {
  return { startMs: cues[0].startMs, endMs: cues[cues.length - 1].endMs };
}

/** 从最终 Markdown 取出随堂笔记正文。 */
function bodyOf(markdown) {
  const lines = String(markdown || '').split('\n');
  const start = lines.findIndex((l) => /^#{1,6}\s+随堂笔记\s*$/.test(l.trim()));
  if (start < 0) return '';
  return lines.slice(start + 1).join('\n');
}

/** 把 LaTeX 写法折回可比较的文本：\varepsilon_0 / \varepsilon _{0} → epsilon0 等。 */
function normalizeForMatch(text) {
  return String(text || '')
    .replace(/\\varepsilon/g, 'epsilon')
    .replace(/\\epsilon/g, 'epsilon')
    .replace(/\\rho/g, 'rho')
    .replace(/\\pi/g, 'pi')
    .replace(/\\varphi/g, 'phi')
    .replace(/\\phi/g, 'phi')
    .replace(/\\[a-zA-Z]+/g, ' ') // 其余命令去掉，避免干扰
    // 下标/上标的写法差异不影响"是否写了这个符号"：\varepsilon_0 与 epsilon0 是同一个
    .replace(/[{}$\\]/g, ' ')
    .replace(/[_^]\s*/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * 判定一次样本的结果，返回结构化结论（不抛错）。
 *
 * 关于"重复旧内容"的判定口径：要求是"不重复**完整**解释"，
 * 允许一句极短的衔接（如"仍然是求…，第一步仍然是选面，选圆柱面"）。
 * 所以这里不按关键词一刀切，而是按**新增正文里来自前文的关键词密度**判断：
 * 只出现一两次属于正常衔接，成段复述才算缺陷。
 */
function judge(before, after, sample) {
  const beforeSections = assembler.existingSections(before);
  const afterSections = assembler.existingSections(after);
  const body = bodyOf(after);
  const guardMarkers = (after.match(/<!-- vm-guard:[^>]*-->/g) || []).length;
  // F-01 之后"待核对"这两个字不再出现在正文（那是模型侧的占位语，已改口径）。
  // 程序写入的降级说明改成 `> **公式已降级**：`，模型侧的疑点进折叠 callout。
  // 两个出口分开计数：混成一个数会看不出"是护栏改的"还是"模型自己没把握"。
  const pendingNotes = (after.match(/^> \*\*公式已降级\*\*：/gm) || []).length;
  const uncertainBlocks = (after.match(/^> \[!question\]- 待核实$/gm) || []).length;
  const handKept = after.includes(HANDWRITTEN.trim());

  const newSections = afterSections.slice(beforeSections.length);
  const added = after.slice(before.length);
  const addedNorm = normalizeForMatch(added);
  const bodyNorm = normalizeForMatch(body);

  // 关键词命中按归一化文本比较（模型用 \varepsilon_0，不能字面比 epsilon0）
  const mustKeepMissing = sample.mustKeep.filter((k) => !bodyNorm.includes(normalizeForMatch(k)));

  // 重复判定：关键词在新增段落里密集出现（>=3 次）才认为是成段复述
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
      // 两段串跑：先让前置片段真实生成并写入，再用它的结果当前文跑目标片段。
      // 这才是真实跟随的形状；固定前文会引入"上下文与证据无关"的假失败。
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

  // 汇总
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
