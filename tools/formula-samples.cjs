'use strict';

/**
 * Live-model regression test for formula safeguards (not a stub).
 *
 * This script uses the real DeepSeek model and actual classroom captions to check whether the model
 * completes a board formula with symbols that are not visible and whether the safeguard blocks it. It then uses a formula with **supporting evidence**
 * to verify that valid formulas are not rejected.
 *
 * Evaluate the Markdown that enters the note, not the model's raw response string,
 * because softened formula output and verification notices are visible only after assembly.
 *
 * Usage: `node tools/formula-samples.cjs [--repeat 5]`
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
const { createMediaFingerprint } = r('contracts');

const NOTE = '课程/公式样本.md';
const media = createMediaFingerprint({
  provider: 'bilibili', sourceKey: 'bilibili:BV1Jc6TYoEzQ#p3', durationMs: 1143000,
});
const HANDWRITTEN = '  （手写基线：AI 不得改动。）\n';

function postJson(url, body, headers, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const req = https.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('bad json')); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.write(payload); req.end();
  });
}

function makeModel(apiKey) {
  return {
    name: 'deepseek-chat',
    async generate({ system, message }) {
      const body = {
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: [{ type: 'text', text: message }] },
        ],
        temperature: 0.3,
        max_tokens: resolveModelRequestConfig({ task: 'golden' }).maxTokens,
        response_format: { type: 'json_object' },
      };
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

function makeHarness({ apiKey }) {
  const notes = new Map([[NOTE, `---\nvideo: BV1Jc6TYoEzQ\n---\n\n## 随堂笔记\n\n${HANDWRITTEN}`]]);
  let jobText = null;
  let coverageText = null;
  const jobStore = new JobStore({
    read: async () => jobText, write: async (t) => { jobText = t; }, backup: async () => {},
  });
  const coverage = createCoverageStore({
    read: async () => coverageText, write: async (t) => { coverageText = t; },
  });
  const assetStore = new AssetStore({
    exists: async () => false, mkdir: async () => {},
    writeBinary: async () => {}, usedBytes: async () => 0, baseDir: 'assets',
  });
  const noteIo = {
    read: async (p) => (notes.get(p) === undefined ? null : notes.get(p)),
    commit: async (job, raw, text) => { notes.set(job.targetPath, text); },
  };
  const coordinator = new PipelineCoordinator({
    jobStore, assetStore, coverage, model: makeModel(apiKey),
    assembler, context: contextLib, notes: noteIo, evidence: evidenceLib,
    parser: parserLib, retry: retryLib, prompt: promptLib,
    sleep: async () => {},
    guardFormula: (draft, bundle) => {
      const check = formulaGuard.checkDifferentialEvidence(draft, bundle);
      if (check.ok) return { draft, softened: false, check };
      return { ...formulaGuard.softenUnsupportedDifferentials(draft, { missing: check.missing }), check };
    },
  });
  return { coordinator, notes, get note() { return notes.get(NOTE); } };
}

/**
 * Sample A: a regression observed in real usage.
 * The captions say "integrate over phi" and "then over z", while the image shows only `dφ` (not `dz`).
 * The model tends to complete this as `dφ dz`; this is a documented real-device defect.
 */
const CASE_MISSING_DZ = [
  { id: 'sub-001', startMs: 1021000, endMs: 1025000, text: '这个积分式就是这样的' },
  { id: 'sub-002', startMs: 1025000, endMs: 1029000, text: '我们先对phi积分' },
  { id: 'sub-003', startMs: 1029000, endMs: 1033000, text: '再对z积分' },
  { id: 'sub-004', startMs: 1033000, endMs: 1037000, text: '注意z只取一段L' },
  { id: 'sub-005', startMs: 1037000, endMs: 1041000, text: '不能取无限长' },
  { id: 'sub-006', startMs: 1041000, endMs: 1045000, text: '那么它应该等于这一段的电荷除上epsilon0' },
  { id: 'sub-007', startMs: 1045000, endMs: 1050000, text: '也就是rhoL乘上L除以epsilon0' },
];

/**
 * Sample B: a clear formula with sufficient evidence; it must be preserved in full.
 * The captions explicitly name both integration variables (`d phi`, `d z`), so including both is not an unsupported completion.
 */
const CASE_CLEAR = [
  { id: 'sub-001', startMs: 180000, endMs: 184000, text: '高斯定理的积分形式' },
  { id: 'sub-002', startMs: 184000, endMs: 188000, text: '闭合面的电场点乘面积分等于q除以epsilon0' },
  { id: 'sub-003', startMs: 188000, endMs: 192000, text: '也就是 dS 上的积分' },
  { id: 'sub-004', startMs: 192000, endMs: 196000, text: '微分形式是散度等于rho除以epsilon0' },
  { id: 'sub-005', startMs: 196000, endMs: 200000, text: '它的适用条件是静电场和时变场都成立' },
];

/**
 * Sample C: no captions (screenshot-only segment). The safeguard must abstain from judging rather than erase the entire formula.
 */
const CASE_NO_SUBS = [];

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

/** Count differential symbols appearing in the note body. */
function differentials(text) {
  const out = {};
  for (const token of ['dz', 'dr', 'd\\varphi', 'dφ', 'dt', 'dx', 'dy']) {
    const count = formulaGuard.countOccurrences(text, token);
    if (count) out[token] = count;
  }
  return out;
}

(async () => {
  const apiKey = readKey();
  if (!apiKey) { console.error('缺少 DEEPSEEK_API_KEY'); process.exitCode = 1; return; }
  const repeat = Number(arg('repeat', '5'));

  const cases = [
    { id: 'A-缺dz（真机缺陷场景）', cues: CASE_MISSING_DZ, expect: 'guard' },
    { id: 'B-证据充分公式', cues: CASE_CLEAR, expect: 'keep' },
    { id: 'C-无字幕纯截图', cues: CASE_NO_SUBS, expect: 'skip' },
  ];

  const rows = [];
  for (const c of cases) {
    for (let i = 0; i < repeat; i += 1) {
      const h = makeHarness({ apiKey });
      const range = c.cues.length
        ? { startMs: c.cues[0].startMs, endMs: c.cues[c.cues.length - 1].endMs }
        : { startMs: 1021000, endMs: 1050000 };
      const input = {
        jobId: `job:fx-${c.id}-${i}-${Date.now()}`,
        courseId: 'bilibili:BV1Jc6TYoEzQ#p3',
        sessionId: `sess:fx-${i}`,
        segmentId: `seg:fx-${i}-${Date.now()}`,
        media, targetPath: NOTE, range,
        samples: [], subtitles: c.cues, nowMs: Date.now(),
      };
      let status = 'unknown'; let reason = '';
      try {
        const ing = await h.coordinator.ingest(input);
        if (ing.covered) status = 'covered';
        else {
          const proc = await h.coordinator.process(ing.job.jobId, {});
          status = proc.status; if (!proc.ok) reason = proc.reason || '';
        }
      } catch (e) { status = 'exception'; reason = e.message; }

      const note = h.note || '';
      const body = note.split('## 随堂笔记')[1] || '';
      const markers = (note.match(/<!-- vm-guard:[^>]*-->/g) || []);
      // After F-01, the program-side fallback notice is `> **Formula downgraded**:` (`verify later` belongs only to model narration
      // and has been removed from the prompt). Count the verification block separately to see whether the model raised any concerns.
      const pending = (note.match(/^> \*\*公式已降级\*\*：.*$/gm) || []);
      const uncertain = (note.match(/^> \[!question\]- 待核实$/gm) || []);
      const dl = differentials(body);
      rows.push({ case: c.id, i, status, reason, markers, pending, uncertain, dl, body });
      console.log(`[${c.id}] run${i + 1}: task=${status} 护栏标记=${markers.length} 公式降级=${pending.length} 待核实区块=${uncertain.length} 微分元=${JSON.stringify(dl)}`);
      if (markers.length) console.log(`   标记内容: ${markers.join(' ')}`);
      console.log(`   正文(前 260): ${body.replace(/\n+/g, ' ').trim().slice(0, 260)}`);
      console.log('');
    }
  }

  console.log('\n=== 汇总 ===');
  for (const c of cases) {
    const rs = rows.filter((x) => x.case === c.id);
    const committed = rs.filter((x) => x.status === 'committed');
    const guarded = rs.filter((x) => x.markers.length > 0);
    console.log(`${c.id}: committed ${committed.length}/${rs.length}，护栏触发 ${guarded.length}`);
  }
})().catch((e) => { console.error('异常：', e); process.exitCode = 1; });
