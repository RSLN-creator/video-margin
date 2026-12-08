'use strict';

/**
 * S6-D 补充验证：提示词改动后，模型会不会**自然**提出配图需求。
 *
 * 为什么必须有这一步：
 *   79 个真实任务里 visualRequests 出现 0 次，日志是 skipped-no-request。
 *   这不是接线问题（桥 enabled、帧证据都在），而是模型从不请求。
 *   靠单测只能守住"提示词里有没有那段话"，守不住"模型读了会不会照做"。
 *
 * 做法：直接用真实 DeepSeek + 真实提示词 + 一段**带板书截图**的证据，
 * 看返回的 JSON 里有没有 visualRequests。不构造假 draft，不注入倾向。
 *
 * 用法：node tools/visual-request-live.cjs [--model deepseek-flash] [--runs 3]
 * 密钥：环境变量 DEEPSEEK_API_KEY，或 ~/.dsh/.credentials.yaml 的同名项。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');

const promptLib = require('../ai/prompts/follow-note');
const evidenceLib = require('../ai/evidence-builder');
const { resolveModelRequestConfig } = require('../ai/model-request-config');
const { parseDraft } = require('../ai/response-parser');

const API_BASE = 'api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-flash';
const OUT_DIR = 'D:\\9_Code_Workspace\\_diag\\s6d-follow';

function readKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY.trim();
  const file = path.join(os.homedir(), '.dsh', '.credentials.yaml');
  if (!fs.existsSync(file)) return '';
  const text = fs.readFileSync(file, 'utf8');
  const m = /^\s*DEEPSEEK_API_KEY\s*:\s*["']?([^"'\r\n#]+)["']?/m.exec(text);
  return m ? m[1].trim() : '';
}

function post(body, { apiKey, model, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ model, ...body });
    const req = https.request({
      hostname: API_BASE,
      path: '/chat/completions',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        authorization: `Bearer ${apiKey}`,
      },
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 400)}`));
          resolve(parsed);
        } catch (e) { reject(new Error(`响应不是 JSON：${data.slice(0, 300)}`)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.write(payload);
    req.end();
  });
}

/** 一张真实的板书截图（隔离库里已有的课程帧）。 */
function pickFrameB64() {
  const dir = 'D:\\9_Code_Workspace\\_work\\vm-isolated-vault\\Video Notes\\_assets';
  if (!fs.existsSync(dir)) return null;
  const stack = [dir];
  const found = [];
  while (stack.length && found.length < 40) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/\.(png|jpg|jpeg)$/i.test(entry.name)) {
        const size = fs.statSync(full).size;
        if (size > 30000 && size < 1_500_000) found.push({ full, size });
      }
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => b.size - a.size);
  const pick = found[0];
  const ext = path.extname(pick.full).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
  return { path: pick.full, size: pick.size, mime, b64: fs.readFileSync(pick.full).toString('base64') };
}

async function main() {
  const argv = process.argv.slice(2);
  const getArg = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  const model = getArg('--model', DEFAULT_MODEL);
  const runs = Number(getArg('--runs', '3'));

  const apiKey = readKey();
  if (!apiKey) { console.error('没有 DEEPSEEK_API_KEY'); process.exitCode = 1; return; }

  const frame = pickFrameB64();
  if (!frame) { console.error('没有可用的课程帧'); process.exitCode = 1; return; }

  const evidenceId = 'evidence-frame-60000';
  const sequence = evidenceLib.buildSequence({
    subtitles: [
      { id: 'sub-001-0', startMs: 60000, endMs: 64500, text: '现在我们把这个推导写成微分形式，先看左边这一项。' },
      { id: 'sub-001-1', startMs: 64500, endMs: 70000, text: '同学们注意黑板上的这个变换，我一步步写下来。' },
    ],
    frames: [{ atMs: 60000, evidenceId, path: frame.path }],
    range: { startMs: 60000, endMs: 70000 },
  });

  const system = promptLib.buildSystemPrompt({});
  const user = promptLib.buildUserMessage({
    sequence,
    contextView: '',
    title: '电磁场理论 · 高斯定理（板书推导）',
    rangeText: '01:00 - 01:10',
    speechGap: '',
  });

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const results = [];

  for (let i = 0; i < runs; i += 1) {
    const started = Date.now();
    let raw = null;
    let finishReason = null;
    let usage = null;
    try {
      const resp = await post({
        messages: [
          { role: 'system', content: system },
          {
            role: 'user',
            content: [
              { type: 'text', text: user },
              { type: 'image_url', image_url: { url: `data:${frame.mime};base64,${frame.b64}` } },
            ],
          },
        ],
        temperature: 0.3,
        // 上限必须够：真实课堂段落常写到 3–5k token，
        // 设 3000 会频繁 finish_reason=length，截断的 JSON 一律解析失败，
        // 于是"模型没请求配图"与"响应被截断"会混成同一个假结论（实测踩过）。
        max_tokens: resolveModelRequestConfig({ task: 'goldenVisual' }).maxTokens,
      }, { apiKey, model });
      raw = resp?.choices?.[0]?.message?.content ?? null;
      finishReason = resp?.choices?.[0]?.finish_reason ?? null;
      usage = resp?.usage ?? null;
    } catch (error) {
      results.push({ run: i + 1, error: String(error?.message || error), elapsedMs: Date.now() - started });
      continue;
    }

    let parsed = null;
    if (raw) {
      // 只做"有没有 visualRequests"的判断，不走契约校验：
      // 这一条要的是模型的意图，不是产物的合法性。
      try {
        const text = String(raw).trim().replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/, '');
        parsed = JSON.parse(text);
      } catch { parsed = null; }
    }
    const visual = parsed?.visualRequests;
    results.push({
      run: i + 1,
      elapsedMs: Date.now() - started,
      finishReason,
      usage,
      promptVersion: promptLib.PROMPT_VERSION,
      jsonParsed: Boolean(parsed),
      hasVisualRequests: Array.isArray(visual) && visual.length > 0,
      visualCount: Array.isArray(visual) ? visual.length : 0,
      visual: Array.isArray(visual) ? visual : null,
      markdownHead: parsed?.markdown ? String(parsed.markdown).slice(0, 200) : null,
      rawHead: raw ? String(raw).slice(0, 300) : null,
    });
    console.log(`[run ${i + 1}/${runs}] visual=${results[i].hasVisualRequests} tokens=${usage?.total_tokens ?? '?'} ${results[i].elapsedMs}ms`);
  }

  const ok = results.filter((r) => !r.error);
  const requested = ok.filter((r) => r.hasVisualRequests).length;
  const summary = {
    model,
    promptVersion: promptLib.PROMPT_VERSION,
    frame: { path: frame.path, bytes: frame.size, mime: frame.mime },
    runs: results.length,
    succeededRuns: ok.length,
    requestedVisual: requested,
    rate: ok.length ? Number((requested / ok.length).toFixed(2)) : null,
    results,
  };
  const file = path.join(OUT_DIR, `visual-request-live-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(summary, null, 2));
  console.log('\n=== 汇总 ===');
  console.log(JSON.stringify({ runs: summary.runs, succeededRuns: summary.succeededRuns, requestedVisual: summary.requestedVisual, rate: summary.rate }, null, 1));
  console.log('结果文件：', file);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
