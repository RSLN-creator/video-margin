'use strict';

/**
 * Live ASR smoke test: verify that the `domain/audio-evidence` → `AssetStore` → transcription-adapter path
 * produces text through the **real DeepSeek API**, rather than passing only with a mock model.
 *
 * The audio source must contain real speech. Built-in TTS on macOS and Windows is not reliable for this test,
 * so provide an external WAV file through `VM_ASR_SAMPLE=/path/to/speech.wav`.
 * When no sample is supplied, **do not fabricate audio**; report `skipped`. Sending a generated sine wave to transcription
 * would produce empty text that could be misinterpreted as a broken pipeline.
 *
 * Usage:
 *   $env:DEEPSEEK_API_KEY = ...(or store it in `~/.dsh/credentials.yaml`)
 *   node tools/asr-smoke.cjs [--sample path.wav]
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.resolve(__dirname, '..');
const audioEvidence = require(path.join(ROOT, 'domain/audio-evidence'));
const { AssetStore } = require(path.join(ROOT, 'infrastructure/asset-store'));
const { speechAdapter } = require(path.join(ROOT, 'adapters/obsidian-pipeline'));

const API_BASE = 'https://api.deepseek.com';

/** Read the API key from `~/.dsh/credentials.yaml`; never print or persist it. */
function loadKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  const file = path.join(os.homedir(), '.dsh', '.credentials.yaml');
  if (!fs.existsSync(file)) return '';
  const text = fs.readFileSync(file, 'utf8');
  const m = /^\s*DEEPSEEK_API_KEY\s*:\s*(.+)$/m.exec(text);
  if (!m) return '';
  return m[1].trim().replace(/^["']|["']$/g, '');
}

/** Minimal model adapter exposing only the `key()` and `asr()` methods required by `speechAdapter`. */
function makeModel(key) {
  return {
    key: () => key,
    asr: async (blob, signal) => {
      const form = new FormData();
      form.append('file', blob, 'seg.wav');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 60000);
      try {
        const res = await fetch(`${API_BASE}/v1/tools/asr`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}` },
          body: form,
          signal: signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal,
        });
        const raw = await res.text();
        if (!res.ok) throw new Error(`ASR ${res.status} ${raw.slice(0, 160)}`);
        const data = JSON.parse(raw);
        return data.text || '';
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--sample');
  const samplePath = at >= 0 ? argv[at + 1] : process.env.VM_ASR_SAMPLE;

  if (!samplePath) {
    console.log('SKIP：没有真实人声样本。');
    console.log('  设置 VM_ASR_SAMPLE=<wav 路径> 后再跑。');
    console.log('  不伪造音频：正弦波送进 ASR 只会拿回空文本，那会被误读成"链路坏了"。');
    return { ok: false, skipped: true };
  }
  if (!fs.existsSync(samplePath)) {
    console.log(`SKIP：样本不存在 ${samplePath}`);
    return { ok: false, skipped: true };
  }

  const key = loadKey();
  if (!key) {
    console.log('SKIP：没有 DeepSeek 密钥（DEEPSEEK_API_KEY 或 ~/.dsh/.credentials.yaml）');
    return { ok: false, skipped: true };
  }

  const wav = fs.readFileSync(samplePath);
  console.log(`样本：${path.basename(samplePath)}（${wav.length} 字节）`);

  // 1. Persist through `AssetStore` using the real filesystem in a temporary directory.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-asr-'));
  const fsp = fs.promises;
  const store = new AssetStore({
    exists: async (p) => fs.existsSync(path.join(root, p)),
    mkdir: async (p) => { await fsp.mkdir(path.join(root, p), { recursive: true }); },
    writeBinary: async (p, buf) => {
      await fsp.mkdir(path.dirname(path.join(root, p)), { recursive: true });
      await fsp.writeFile(path.join(root, p), buf);
    },
    readBinary: async (p) => fsp.readFile(path.join(root, p)),
    usedBytes: async () => 0,
    baseDir: 'assets',
  });

  const saved = await store.saveAudio({ courseKey: 'smoke', startMs: 0, endMs: 15000, buffer: wav });
  console.log(`落盘：${saved.path}（sha256 ${saved.sha256.slice(0, 16)}…）`);

  // 2. Read the file back and transcribe it through the real adapter.
  const adapter = speechAdapter(() => makeModel(key), (p) => store.readBytes(p));
  const buffer = await store.readBytes(saved.path);
  if (!buffer) throw new Error('音频读不回：落盘与读取不一致');

  const started = Date.now();
  const result = await adapter.transcribe({
    buffer,
    range: { startMs: 0, endMs: 15000 },
    signal: null,
  });
  const elapsed = Date.now() - started;

  const text = String(result.text || '').trim();
  console.log(`转写（${elapsed}ms）：${text ? `${text.slice(0, 200)}${text.length > 200 ? '…' : ''}` : '（空）'}`);
  console.log(`字数：${Array.from(text).length}`);
  console.log(`区间：${result.startMs}–${result.endMs}（来自音频，不是猜的）`);

  // 3. Verify codec round-trip: the real WAV must decode back into PCM.
  const pcm = audioEvidence.decodePcmBase64(
    fs.readFileSync(path.join(root, saved.path)).subarray(44).toString('base64'),
  );
  console.log(`PCM 样本：${pcm.length}（时长 ${(pcm.length / 16000).toFixed(2)}s @16k）`);

  fs.rmSync(root, { recursive: true, force: true });
  return { ok: Boolean(text), chars: Array.from(text).length, elapsedMs: elapsed, text };
}

main()
  .then((r) => {
    if (r.skipped) process.exitCode = 2;
    else if (!r.ok) process.exitCode = 1;
  })
  .catch((error) => {
    console.error('失败：', error.message);
    process.exitCode = 1;
  });
